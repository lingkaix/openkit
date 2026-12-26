import {
  ExecutionAttemptIdSchema,
  entityIdPattern,
  GitFailureExplanationReaderSchema,
  GitFailureExplanationSchema,
  ItemIdSchema,
  LaunchIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { NativeEnvironmentValuesSchema } from './native-environment.js';

/**
 * Private Harness control vocabulary owned by `legacy:docs/specs/20260703-worker_control_protocol.md` (section Harness Control Operations). Exact producer assertions and descriptive readers share the known field definitions; effect-bearing command bodies remain exact.
 */

/** Default authored active-Turn operating bound; resources and exact binding exclusions still apply. */
export const HARNESS_DEFAULT_MAX_ACTIVE_TURNS = 20;

/** Value-free pre-native startup diagnostics carried by a private Harness refusal. */
export const WorkerStartupFailureSchema = z
  .object({
    explanation: GitFailureExplanationSchema.optional(),
    stage: z.enum([
      'package_validation',
      'runtime_supply',
      'workspace_materialization',
      'adapter_prepare',
      'integration_ready',
      'worker_control_ready',
      'native_spawn',
    ]),
    reason: z.enum([
      'failed',
      'missing_file',
      'permission_denied',
      'invalid_json',
      'retained_baseline_unavailable',
      'retained_baseline_conflict',
      'retained_source_unavailable',
      'retained_source_conflict',
      'git_init_failed',
      'git_fetch_failed',
      'git_fetch_commit_unavailable',
      'git_fetch_tls_failed',
      'git_fetch_http_refused',
      'git_fetch_transport_failed',
      'git_checkout_failed',
      'control_timeout',
    ]),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.explanation &&
      (value.stage !== value.explanation.stage || value.reason !== value.explanation.code)
    ) {
      context.addIssue({ code: 'custom', message: 'Startup failure and explanation must agree.' });
    }
    if (value.reason === 'git_fetch_http_refused' && !value.explanation) {
      context.addIssue({
        code: 'custom',
        message: 'HTTP refusal requires a normalized observation.',
      });
    }
  });

/** Closed startup failure metadata; arbitrary exception text is never transport data. */
export type WorkerStartupFailure = z.infer<typeof WorkerStartupFailureSchema>;

/** The seven fixed private Harness operation literals. */
export const HarnessOperationSchema = z.enum([
  'session.open',
  'session.inspect',
  'turn.start',
  'turn.steer',
  'turn.interrupt',
  'session.close',
  'harness.drain',
]);

/** One fixed private Harness operation. */
export type HarnessOperation = z.infer<typeof HarnessOperationSchema>;

/** Bounded opaque protocol identity without control separators. */
export const HarnessIdentitySchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\0\r\n]+$/);

/** Lowercase SHA-256 hex digest used by operation ids, handle digests, and compatibility keys. */
export const HarnessSha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** A 43-character unpadded base64url encoding of 32 CSPRNG bytes. */
export const HarnessRouteCredentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Resume pair recorded for the predecessor launch: its id and its accepted handle digest. */
export const HarnessResumeSchema = z
  .object({ digest: HarnessSha256HexSchema, locator: LaunchIdSchema })
  .strict();

/** Resume pair carried by `session.open`. */
export type HarnessResume = z.infer<typeof HarnessResumeSchema>;

/**
 * Session-static private Vault runtime environment delivered only with `session.open`.
 * Names and bounds follow Session-Static Vault Runtime Environment in the NanoHost owner.
 */
export const HarnessRuntimeEnvironmentSchema = z
  .record(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    z
      .string()
      .min(1)
      .regex(/^[^\0]*$/)
      .refine((value) => Buffer.byteLength(value) <= 64 * 1024)
  )
  .refine((value) => Object.keys(value).length <= 128);

const HarnessSessionSelectorShape = {
  launchId: LaunchIdSchema,
  harnessHandleId: HarnessIdentitySchema,
};

/** `session.open` fields NanoCore queues; the two loopback credentials are minted at dispatch. */
const HarnessSessionOpenQueuedBodyCoreSchema = z
  .object({
    ...HarnessSessionSelectorShape,
    adapterId: HarnessIdentitySchema,
    maxActiveTurns: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    nativeEnvironment: NativeEnvironmentValuesSchema.optional(),
    bindingCompatibilityKey: HarnessSha256HexSchema,
    effectiveSetupGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    resume: HarnessResumeSchema.nullable(),
    threadId: ThreadIdSchema,
    workspaceId: WorkspaceIdSchema,
  })
  .strict();

/** `turn.start` fields NanoCore queues; the three upstream route tokens are minted at dispatch. */
const HarnessTurnStartQueuedBodyCoreSchema = z
  .object({
    ...HarnessSessionSelectorShape,
    aepRef: HarnessIdentitySchema,
    contextPackageId: HarnessIdentitySchema,
    contextRef: HarnessIdentitySchema,
    deadline: HarnessIdentitySchema.refine((value) => !Number.isNaN(Date.parse(value))),
    leaseId: HarnessIdentitySchema,
    packageSnapshotId: HarnessIdentitySchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    turnSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    workspaceId: WorkspaceIdSchema,
  })
  .strict();

/** Exact staged `session.open` body after dispatch credential materialization, before live-only handoff fields. */
const HarnessSessionOpenCredentialBodyCoreSchema = HarnessSessionOpenQueuedBodyCoreSchema.extend({
  capabilityLoopbackCredential: HarnessRouteCredentialSchema,
  inferenceLoopbackCredential: HarnessRouteCredentialSchema,
})
  .strict()
  .refine((body) => body.capabilityLoopbackCredential !== body.inferenceLoopbackCredential, {
    message: 'Session loopback credentials must be distinct.',
  });

/** Exact `session.open` wire body delivered in the live dispatch response. */
const HarnessSessionOpenBodyCoreSchema = HarnessSessionOpenCredentialBodyCoreSchema.extend({
  /** Remaining end-to-end open allowance minted at live handoff; never queued identity. */
  openAllowanceMs: z.number().positive().max(Number.MAX_SAFE_INTEGER),
  runtimeEnvironment: HarnessRuntimeEnvironmentSchema.optional(),
}).strict();

/** Exact `turn.start` wire body delivered in the live dispatch response. */
const HarnessTurnStartBodyCoreSchema = HarnessTurnStartQueuedBodyCoreSchema.extend({
  capabilityToken: HarnessRouteCredentialSchema,
  inferenceToken: HarnessRouteCredentialSchema,
  workerControlToken: HarnessRouteCredentialSchema,
})
  .strict()
  .refine(
    (body) =>
      new Set([body.capabilityToken, body.inferenceToken, body.workerControlToken]).size === 3,
    { message: 'Turn route tokens must be distinct.' }
  );

/** Reference-only retained instruction; text is materialized from the original Item at dispatch. */
export const HarnessTurnSteerQueuedBodySchema = z
  .object({
    ...HarnessSessionSelectorShape,
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    leaseId: HarnessIdentitySchema,
    packageSnapshotId: HarnessIdentitySchema,
    turnSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    inputItemId: ItemIdSchema,
    inputDigest: HarnessSha256HexSchema,
  })
  .strict();

/** The 16 KiB that a person may write, and the mark of the submission that Core adds to them. */
export const HARNESS_STEER_INPUT_MAX_BYTES = 16 * 1024 + 128;

/** Bounded typed user text for the authenticated downward exchange. */
export const HarnessTurnSteerBodySchema = HarnessTurnSteerQueuedBodySchema.extend({
  input: z
    .string()
    .refine(
      (value) =>
        value.trim().length > 0 &&
        Buffer.byteLength(value, 'utf8') <= HARNESS_STEER_INPUT_MAX_BYTES &&
        Buffer.from(value, 'utf8').toString('utf8') === value
    ),
}).strict();

/** Exact private live-steer wire body. */
export type HarnessTurnSteerBody = z.infer<typeof HarnessTurnSteerBodySchema>;

/** Exact `session.inspect` and `session.close` body. */
const HarnessSessionSelectorBodyCoreSchema = z.object(HarnessSessionSelectorShape).strict();
const HarnessPreBindObservationSchema = z.strictObject({
  bootId: HarnessIdentitySchema,
  participantId: HarnessIdentitySchema,
  membershipRevision: z.number().int().nonnegative().safe(),
  connectionGeneration: z.number().int().positive().safe(),
  physicalEpoch: HarnessIdentitySchema,
  admissionRef: HarnessIdentitySchema,
  roster: z
    .array(
      z.strictObject({
        harnessInstanceId: HarnessIdentitySchema,
        nextSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      })
    )
    .min(1),
});

/** Exact `turn.interrupt` body; the purpose is never inferred and has one value. */
const HarnessTurnInterruptBodyCoreSchema = z
  .object({
    ...HarnessSessionSelectorShape,
    leaseId: HarnessIdentitySchema,
    purpose: z.literal('interrupt'),
    turnId: TurnIdSchema,
  })
  .strict();

/** Exact `harness.drain` body. */
const HarnessDrainBodyCoreSchema = z.object({}).strict();

/** Exact queued session-open instruction. */
export const HarnessSessionOpenQueuedBodySchema = HarnessSessionOpenQueuedBodyCoreSchema;
/** Exact queued Turn-start instruction. */
export const HarnessTurnStartQueuedBodySchema = HarnessTurnStartQueuedBodyCoreSchema;
/** Exact AgentSession selector instruction. */
export const HarnessSessionSelectorBodySchema = HarnessSessionSelectorBodyCoreSchema;
/** Exact Turn interruption instruction. */
export const HarnessTurnInterruptBodySchema = HarnessTurnInterruptBodyCoreSchema;
/** Exact drain instruction. */
export const HarnessDrainBodySchema = HarnessDrainBodyCoreSchema;
/** Exact staged session-open instruction, including its two dispatch credentials but no live-only handoff fields. */
export const HarnessSessionOpenCredentialBodySchema = HarnessSessionOpenCredentialBodyCoreSchema;
/** Exact live session-open instruction, including its two credentials. */
export const HarnessSessionOpenBodySchema = HarnessSessionOpenBodyCoreSchema;
/** Exact live Turn-start instruction, including its three credentials. */
export const HarnessTurnStartBodySchema = HarnessTurnStartBodyCoreSchema;

/** Parsed `session.open` wire body. */
export type HarnessSessionOpenBody = z.infer<typeof HarnessSessionOpenBodySchema>;
/** Parsed `turn.start` wire body. */
export type HarnessTurnStartBody = z.infer<typeof HarnessTurnStartBodySchema>;
/** Parsed `session.inspect` or `session.close` body. */
export type HarnessSessionSelectorBody = z.infer<typeof HarnessSessionSelectorBodySchema>;
/** Parsed `turn.interrupt` body. */
export type HarnessTurnInterruptBody = z.infer<typeof HarnessTurnInterruptBodySchema>;

/** Closed wire command-body schema for each operation. */
export const HarnessCommandBodySchemas = {
  'harness.drain': HarnessDrainBodySchema,
  'session.close': HarnessSessionSelectorBodySchema,
  'session.inspect': HarnessSessionSelectorBodySchema.extend({
    adoption: HarnessPreBindObservationSchema.optional(),
  }),
  'session.open': HarnessSessionOpenBodySchema,
  'turn.interrupt': HarnessTurnInterruptBodySchema,
  'turn.start': HarnessTurnStartBodySchema,
  'turn.steer': HarnessTurnSteerBodySchema,
} as const satisfies Record<HarnessOperation, z.ZodType>;

/** Closed queued command-body schema for each operation; secrets are absent until dispatch. */
export const HarnessQueuedCommandBodySchemas = {
  ...HarnessCommandBodySchemas,
  'session.open': HarnessSessionOpenQueuedBodySchema,
  'turn.start': HarnessTurnStartQueuedBodySchema,
  'turn.steer': HarnessTurnSteerQueuedBodySchema,
} as const satisfies Record<HarnessOperation, z.ZodType>;

/** Exact private command envelope returned by the pull route. */
export const HarnessCommandEnvelopeSchema = z
  .object({
    body: z.record(z.string(), z.unknown()),
    harnessInstanceId: HarnessIdentitySchema,
    operation: HarnessOperationSchema,
    operationId: HarnessSha256HexSchema,
    schemaVersion: z.literal(2),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

/** One private Harness command. */
export type HarnessCommandEnvelope = z.infer<typeof HarnessCommandEnvelopeSchema>;

/** Closed refusal reason vocabulary. */
export const HarnessRefusalReasonSchema = z.enum([
  'missing',
  'stale',
  'conflict',
  'unsupported',
  'busy',
  'dependency_failed',
  'cleanup_required',
]);

/** One refusal reason. */
export type HarnessRefusalReason = z.infer<typeof HarnessRefusalReasonSchema>;

/** Exact exhausted admission bound; diagnostics never guess a physical resource cause. */
export const HarnessExhaustedBoundSchema = z.enum([
  'harness.activeTurns',
  'harness.openSessions',
  'harnessHandle.activeTurn',
  'harness.draining',
  'sandbox.activeTurns',
  'adapter.isolationProof',
]);

/**
 * One fixed warning that stored refusals of earlier releases can carry. No current producer writes it: an MCP entry of the person no longer refuses a Turn.
 * The two literals are retained data, so a stored refusal stays readable only while they are unchanged.
 */
const HarnessConfigCollisionDiagnosticSchema = z
  .object({
    code: z.literal('native_config_collision'),
    message: z.literal(
      'Warning: an authored MCP entry conflicts with a protected OpenKit id. Rename the authored entry before retrying this Turn.'
    ),
  })
  .strict();

/**
 * Why the runtime does not work with the configuration of the person: the MCP entry at fault, when it is known, and one closed problem. It never holds text of the runtime, because that text can repeat a value of the configuration.
 */
export const HarnessNativeConfigurationRefusalSchema = z
  .object({
    entry: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .nullable(),
    problem: z.enum([
      'command_and_url',
      'no_command_or_url',
      'wrong_field_type',
      'unsupported_field',
      'required_not_connected',
      'invalid',
    ]),
  })
  .strict();

/** The entry and the problem for which a runtime refused the configuration of the person. */
export type HarnessNativeConfigurationRefusal = z.infer<
  typeof HarnessNativeConfigurationRefusalSchema
>;

/**
 * Which supplied Skill could not be placed or loaded, and one closed problem. It never holds paths,
 * file contents, or runtime text.
 */
export const HarnessSkillSupplyRefusalSchema = z
  .object({
    entry: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      .nullable(),
    problem: z.enum([
      'invalid_supply_list',
      'unsupported_entry',
      'missing_skill_file',
      'digest_mismatch',
      'runtime_load_failed',
    ]),
  })
  .strict();

/** The supplied Skill entry and closed problem for which a Worker start was refused. */
export type HarnessSkillSupplyRefusal = z.infer<typeof HarnessSkillSupplyRefusalSchema>;

/**
 * Refusal body. `startupFailure` is the value-free pre-native stage and reason that a dependency-failed `turn.start` or workspace-materialization `session.open` refusal may carry.
 * `nativeConfiguration` says which part of the person's configuration a dependency-failed `session.open` or `turn.start` could not work with.
 * `skillSupply` says which supplied Skill a dependency-failed `session.open` or `turn.start` could not place or load.
 * `diagnostics` is read only from stored refusals of earlier releases.
 */
export const HarnessRefusedBodySchema = z
  .object({
    reasonCode: HarnessRefusalReasonSchema,
    diagnostics: z.tuple([HarnessConfigCollisionDiagnosticSchema]).optional(),
    exhaustedBound: HarnessExhaustedBoundSchema.optional(),
    nativeConfiguration: HarnessNativeConfigurationRefusalSchema.optional(),
    skillSupply: HarnessSkillSupplyRefusalSchema.optional(),
    startupFailure: WorkerStartupFailureSchema.optional(),
    retainedSessionWork: z.enum(['suspended', 'queued']).optional(),
  })
  .strict();

/** Exact unknown-outcome body. */
export const HarnessUnknownBodySchema = z
  .object({ reasonCode: z.literal('outcome_unknown') })
  .strict();

const NativeHandleShape = {
  nativeHandleDigest: HarnessSha256HexSchema.nullable(),
};

/** Requires a digest exactly when the handle is ready. */
function readyHasDigest(body: {
  readonly nativeHandleDigest: string | null;
  readonly nativeHandleState: string;
}): boolean {
  return (body.nativeHandleState === 'ready') === (body.nativeHandleDigest !== null);
}

const ChildStateSchema = z.enum(['absent', 'running', 'stopping', 'unknown']);

/** Sandbox Git client's new-checkout evidence; retained slots never establish another baseline. */
export const WorkspaceGitBaselineSchema = z
  .object({
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    tree: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  })
  .strict();

/** Closed success-body schema for each operation. */
export const HarnessSuccessBodySchemas = {
  'turn.steer': z
    .object({
      state: z.literal('accepted'),
      turnId: TurnIdSchema,
      inputItemId: ItemIdSchema,
      inputDigest: HarnessSha256HexSchema,
    })
    .strict(),
  'harness.drain': z
    .object({
      activeTurns: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      openSessions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      state: z.literal('draining'),
    })
    .strict(),
  'session.close': z
    .object({
      childState: ChildStateSchema.optional(),
      privateState: z.literal('absent'),
      state: z.literal('closed'),
    })
    .strict(),
  'session.inspect': z
    .object({
      ...NativeHandleShape,
      childState: ChildStateSchema,
      cleanupState: z.enum(['clean', 'pending', 'unknown']),
      nativeHandleState: z.enum(['pending', 'ready', 'absent', 'unknown']),
      state: z.enum(['open', 'active', 'closing', 'closed', 'failed']),
    })
    .strict()
    .refine(readyHasDigest),
  'session.open': z
    .object({
      ...NativeHandleShape,
      workspaceGitBaseline: WorkspaceGitBaselineSchema.optional(),
      maxActiveTurns: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      nativeHandleState: z.enum(['pending', 'ready']),
      state: z.literal('open'),
    })
    .strict()
    .refine(readyHasDigest),
  'turn.interrupt': z
    .object({ childState: ChildStateSchema.optional(), state: z.literal('interrupted') })
    .strict(),
  'turn.start': z
    .object({
      ...NativeHandleShape,
      nativeHandleState: z.enum(['pending', 'ready']),
      state: z.literal('started'),
    })
    .strict()
    .refine(readyHasDigest),
} as const satisfies Record<HarnessOperation, z.ZodType>;

/** Exact result envelope posted by Sandbox Integration. */
export const HarnessResultEnvelopeSchema = z
  .object({
    body: z.record(z.string(), z.unknown()),
    disposition: z.enum(['succeeded', 'refused', 'unknown']),
    harnessInstanceId: HarnessIdentitySchema,
    operationId: HarnessSha256HexSchema,
    schemaVersion: z.literal(2),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

/** One private Harness result. */
export type HarnessResultEnvelope = z.infer<typeof HarnessResultEnvelopeSchema>;

/**
 * Validates one result body against the operation it settles.
 *
 * @param operation The dispatched operation the result settles.
 * @param result The already envelope-validated result.
 * @returns Whether the body is exact for that operation and disposition.
 */
export function isHarnessResultBodyValid(
  operation: HarnessOperation,
  result: Pick<HarnessResultEnvelope, 'body' | 'disposition'>
): boolean {
  if (result.disposition === 'unknown') {
    return HarnessUnknownBodySchema.safeParse(result.body).success;
  }
  if (result.disposition === 'refused') {
    const refused = HarnessRefusedBodySchema.safeParse(result.body);
    return (
      refused.success &&
      (refused.data.diagnostics === undefined ||
        (operation === 'turn.start' && refused.data.reasonCode === 'dependency_failed')) &&
      (refused.data.nativeConfiguration === undefined ||
        (refused.data.reasonCode === 'dependency_failed' &&
          (operation === 'session.open' || operation === 'turn.start'))) &&
      (refused.data.skillSupply === undefined ||
        (refused.data.reasonCode === 'dependency_failed' &&
          (operation === 'session.open' || operation === 'turn.start'))) &&
      (refused.data.retainedSessionWork === undefined ||
        (operation === 'session.open' && refused.data.reasonCode === 'dependency_failed')) &&
      (refused.data.startupFailure === undefined ||
        (refused.data.reasonCode === 'dependency_failed' &&
          (operation === 'turn.start' ||
            (operation === 'session.open' &&
              refused.data.startupFailure.stage === 'workspace_materialization'))))
    );
  }
  return HarnessSuccessBodySchemas[operation].safeParse(result.body).success;
}

/** Reads the descriptive command envelope; its effect-bearing body stays exact. */
export const HarnessCommandEnvelopeReaderSchema = HarnessCommandEnvelopeSchema.strip();

/** Reads normalized startup diagnostics, preserving all closed cross-field constraints. */
export const WorkerStartupFailureReaderSchema = WorkerStartupFailureSchema.safeExtend({
  explanation: GitFailureExplanationReaderSchema.optional(),
}).strip();

const HarnessRefusedBodyReaderSchema = HarnessRefusedBodySchema.extend({
  diagnostics: z.tuple([HarnessConfigCollisionDiagnosticSchema.strip()]).optional(),
  nativeConfiguration: HarnessNativeConfigurationRefusalSchema.strip().optional(),
  skillSupply: HarnessSkillSupplyRefusalSchema.strip().optional(),
  startupFailure: WorkerStartupFailureReaderSchema.optional(),
}).strip();
const HarnessUnknownBodyReaderSchema = HarnessUnknownBodySchema.strip();
const HarnessSuccessBodyReaderSchemas = {
  'harness.drain': HarnessSuccessBodySchemas['harness.drain'].strip(),
  'session.close': HarnessSuccessBodySchemas['session.close'].strip(),
  'session.inspect': HarnessSuccessBodySchemas['session.inspect'].strip(),
  'session.open': HarnessSuccessBodySchemas['session.open']
    .safeExtend({
      workspaceGitBaseline: WorkspaceGitBaselineSchema.strip().optional(),
    })
    .strip(),
  'turn.interrupt': HarnessSuccessBodySchemas['turn.interrupt'].strip(),
  'turn.start': HarnessSuccessBodySchemas['turn.start'].strip(),
  'turn.steer': HarnessSuccessBodySchemas['turn.steer'].strip(),
} as const;

/**
 * Reads the known result body for its dispatched operation before identity or use.
 *
 * @param operation Exact operation selected by the durable command owner.
 * @param result Envelope-validated result.
 * @returns Only the admitted descriptive core.
 * @throws When required fields, closed values or operation-specific diagnostics disagree.
 */
export function parseHarnessResultBody(
  operation: HarnessOperation,
  result: Pick<HarnessResultEnvelope, 'body' | 'disposition'>
): Record<string, unknown> {
  if (
    result.body.diagnostics !== undefined &&
    (result.disposition !== 'refused' || operation !== 'turn.start')
  )
    throw new Error('Harness configuration warning requires a turn.start dependency refusal.');
  if (result.body.startupFailure !== undefined && result.disposition !== 'refused')
    throw new Error('Harness startup failure requires a dependency refusal.');
  if (result.disposition === 'unknown') return HarnessUnknownBodyReaderSchema.parse(result.body);
  if (result.disposition === 'refused') {
    const body = HarnessRefusedBodyReaderSchema.parse(result.body);
    if (body.diagnostics !== undefined && body.reasonCode !== 'dependency_failed')
      throw new Error('Harness configuration warning requires a turn.start dependency refusal.');
    if (
      body.nativeConfiguration !== undefined &&
      (body.reasonCode !== 'dependency_failed' ||
        (operation !== 'session.open' && operation !== 'turn.start'))
    )
      throw new Error('A native configuration refusal requires a dependency refusal of a start.');
    if (
      body.skillSupply !== undefined &&
      (body.reasonCode !== 'dependency_failed' ||
        (operation !== 'session.open' && operation !== 'turn.start'))
    )
      throw new Error('A Skill supply refusal requires a dependency refusal of a start.');
    if (
      body.retainedSessionWork !== undefined &&
      (operation !== 'session.open' || body.reasonCode !== 'dependency_failed')
    )
      throw new Error('Retained session work requires a session.open dependency refusal.');
    if (
      body.startupFailure !== undefined &&
      (body.reasonCode !== 'dependency_failed' ||
        (operation !== 'turn.start' &&
          (operation !== 'session.open' ||
            body.startupFailure.stage !== 'workspace_materialization')))
    ) {
      throw new Error('Harness startup failure is invalid for this operation.');
    }
    return body;
  }
  return HarnessSuccessBodyReaderSchemas[operation].parse(result.body);
}

/** Reads the descriptive result envelope; the durable operation selects its body reader. */
export const HarnessResultEnvelopeReaderSchema = HarnessResultEnvelopeSchema.strip();

const WorkerShimSandboxIncarnationIdSchema = z.string().regex(entityIdPattern('sbxi'));
const WorkerShimWorkerIdSchema = z.string().regex(entityIdPattern('wkr'));

const WorkerShimSessionSchema = z
  .object({
    sandboxIncarnationId: WorkerShimSandboxIncarnationIdSchema,
    connectionGeneration: z.number().int().nonnegative(),
  })
  .strict();

const WorkerShimOperationKeySchema = z
  .object({
    operationId: HarnessIdentitySchema,
    workerId: WorkerShimWorkerIdSchema,
    payloadDigest: HarnessSha256HexSchema,
  })
  .strict();

const WorkerShimTurnShape = {
  workerId: WorkerShimWorkerIdSchema,
  turnId: TurnIdSchema,
  attemptId: ExecutionAttemptIdSchema,
};

const WorkerShimStartSchema = z
  .object({
    workerId: WorkerShimWorkerIdSchema,
    adapterId: HarnessIdentitySchema,
    launchId: LaunchIdSchema,
    workSlotRef: HarnessIdentitySchema,
    resume: HarnessResumeSchema.nullable(),
  })
  .strict();

const WorkerShimDesiredWorkerSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('run'), worker: WorkerShimStartSchema }).strict(),
  z.object({ state: z.literal('stop'), workerId: WorkerShimWorkerIdSchema }).strict(),
]);

const WorkerShimKeyedWorkSchema = WorkerShimOperationKeySchema.extend({
  ...WorkerShimTurnShape,
  inputRef: HarnessIdentitySchema,
});

const WorkerShimInterruptSchema = z
  .object({
    ...WorkerShimTurnShape,
    requestId: HarnessIdentitySchema,
    cause: z.literal('observation_limit_reached').optional(),
  })
  .strict();

/** Exact producer and consumer codec for the Worker Shim's full desired set. */
export const WorkerShimDesiredSetSchema = z
  .object({
    session: WorkerShimSessionSchema,
    revision: z.number().int().nonnegative(),
    workers: z.array(WorkerShimDesiredWorkerSchema),
    inputs: z.array(WorkerShimKeyedWorkSchema.extend({ routeGrant: HarnessIdentitySchema })),
    steers: z.array(WorkerShimKeyedWorkSchema),
    interrupts: z.array(WorkerShimInterruptSchema),
    acknowledgedOperations: z.array(WorkerShimOperationKeySchema),
  })
  .strict();

const WorkerShimBestEffortSchema = z.object({ kind: z.literal('best-effort') });
const WorkerShimAbsentSchema = z
  .object({
    state: z.literal('absent'),
    workerId: WorkerShimWorkerIdSchema,
  })
  .strict();

const WorkerShimObservationSchema = z
  .object({
    workerId: WorkerShimWorkerIdSchema,
    state: z.enum(['running', 'stopping', 'exited']),
    stop: WorkerShimBestEffortSchema.strict(),
    absence: WorkerShimAbsentSchema.optional(),
  })
  .strict();

const WorkerShimReceiptSchema = z
  .object({
    kind: z.enum(['input', 'steer']),
    key: WorkerShimOperationKeySchema,
    disposition: z.enum(['accepted', 'refused', 'unknown']),
  })
  .strict();

const WorkerShimInterruptReceiptSchema = WorkerShimInterruptSchema.extend({
  disposition: z.enum(['cancelled', 'refused', 'unknown']),
});

/** Exact emitter codec for the Worker Shim's complete inventory and original receipts. */
export const WorkerShimInventorySchema = z
  .object({
    session: WorkerShimSessionSchema,
    workers: z.array(WorkerShimObservationSchema),
    receipts: z.array(WorkerShimReceiptSchema),
    interrupts: z.array(WorkerShimInterruptReceiptSchema),
  })
  .strict();

const WorkerShimUnsupportedRequirements = { requiredFeatures: z.never().optional() };

/** Strips descriptive additions while refusing unsupported requirements and Worker-supplied identity. */
export const WorkerShimInventoryReaderSchema = WorkerShimInventorySchema.extend({
  ...WorkerShimUnsupportedRequirements,
  actor: z.never().optional(),
  responsibleUserId: z.never().optional(),
  workers: z.array(
    WorkerShimObservationSchema.extend({
      ...WorkerShimUnsupportedRequirements,
      stop: WorkerShimBestEffortSchema.extend(WorkerShimUnsupportedRequirements),
      absence: WorkerShimAbsentSchema.extend(WorkerShimUnsupportedRequirements).strip().optional(),
    }).strip()
  ),
  receipts: z.array(
    WorkerShimReceiptSchema.extend({
      ...WorkerShimUnsupportedRequirements,
      key: WorkerShimOperationKeySchema.extend(WorkerShimUnsupportedRequirements).strip(),
    }).strip()
  ),
  interrupts: z.array(
    WorkerShimInterruptReceiptSchema.extend(WorkerShimUnsupportedRequirements).strip()
  ),
}).strip();
