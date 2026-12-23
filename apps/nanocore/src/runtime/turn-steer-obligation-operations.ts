import { isDeepStrictEqual } from 'node:util';
import {
  ExecutionAttemptIdSchema,
  ItemIdSchema,
  RequestIdSchema,
  TurnIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import { submissionIdOf } from './submission-mark.js';

/*
 * What Core still owes an instruction that it sent to a running Worker.
 *
 * The Item of the instruction keeps its text, the answer to the person and the report of the Worker.
 * An accepted instruction is one that the Worker took in, and that proves nothing about its processing.
 * So the attempt that it went to holds an obligation from before the contact. Only two things end it:
 * the Worker processes exactly this input on this Turn, or it is proved that the instruction never
 * reached the Worker. The end of the Turn or of the attempt changes nothing about it.
 */

const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** What identifies one instruction and the one command that carries it. */
const InstructionSchema = z.object({
  /** The Item that keeps the text, and the request that it came with. */
  itemId: ItemIdSchema,
  requestId: RequestIdSchema,
  turnId: TurnIdSchema,
  /** SHA-256 of the exact bytes for the Worker, with the mark of the submission. */
  inputDigest: DigestSchema,
  /** The command, the Harness instance that it went to, and its place in the order of that instance. */
  operationId: z.string().min(1).max(256),
  harnessInstanceId: z.string().min(1).max(256),
  sequence: z.number().int().nonnegative(),
});
/** One instruction that is about to go to the Worker of an attempt. */
export type SentInstruction = z.infer<typeof InstructionSchema>;

/** What ended an obligation. The kinds are closed; a later version may add members to one of them. */
const EvidenceSchema = z.discriminatedUnion('kind', [
  /** The Worker reported that its native work processes these exact bytes. */
  z.looseObject({ kind: z.literal('consumed'), recordedAt: z.iso.datetime() }),
  /** It had no effect: Core never sent it, or the Worker refused it before any contact. */
  z.looseObject({
    kind: z.literal('not-delivered'),
    decidedBy: z.enum(['core', 'worker']),
    reason: z.string().min(1).max(128),
    recordedAt: z.iso.datetime(),
  }),
]);

/** The column `input_obligations_json` of one attempt. A later version may add members. */
const ObligationsV1Schema = z.looseObject({
  version: z.literal(1),
  inputs: z.array(
    z.looseObject({ ...InstructionSchema.shape, evidence: EvidenceSchema.nullable() })
  ),
});
type Obligations = z.infer<typeof ObligationsV1Schema>;

function refuse(
  code: 'conflict' | 'invalid_request' | 'not_found' | 'recovery_required',
  check: string
): never {
  throw new StorageOperationRefusalError(code, { owner: 'Execution', check, stage: 'apply' });
}

/** Reads the attempt from its row and, apart from it, what the row stores about its instructions. */
function readObligations(
  tx: StorageReadTx,
  attemptId: string
): { readonly turnId: string; readonly phase: string; readonly known: Obligations } {
  const attempt =
    tx.get<{ readonly turnId: string; readonly phase: string; readonly stored: string | null }>(
      `SELECT turn_id AS turnId, phase, input_obligations_json AS stored
       FROM scheduler_execution_attempts WHERE attempt_id = ?`,
      attemptId
    ) ?? refuse('not_found', 'instruction-attempt');
  const { turnId, phase, stored } = attempt;
  if (stored === null) return { turnId, phase, known: { version: 1, inputs: [] } };
  const parsed = ObligationsV1Schema.safeParse(JSON.parse(stored));
  if (!parsed.success) return refuse('recovery_required', 'instruction-obligations');
  return { turnId, phase, known: parsed.data };
}

/** The instructions of one attempt that nobody proved to be processed or not delivered. */
export function readOpenInstructions(tx: StorageReadTx, attemptId: string): readonly string[] {
  return readObligations(tx, attemptId).known.inputs.flatMap(({ itemId, evidence }) =>
    evidence === null ? [itemId] : []
  );
}

const HoldSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  attemptId: ExecutionAttemptIdSchema,
  instruction: InstructionSchema.strict(),
});
type HoldInput = z.output<typeof HoldSchema>;

const ConcludeSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  attemptId: ExecutionAttemptIdSchema,
  finding: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('consumed'),
      submissionId: DigestSchema,
      inputDigest: DigestSchema,
    }),
    z.strictObject({
      kind: z.literal('not-delivered'),
      itemId: ItemIdSchema,
      decidedBy: z.enum(['core', 'worker']),
      reason: z.string().min(1).max(128),
    }),
  ]),
});
export type ConcludeInput = z.output<typeof ConcludeSchema>;

function parse<T extends z.ZodType>(schema: T, payload: unknown): z.output<T> {
  const parsed = schema.safeParse(payload);
  return parsed.success ? parsed.data : refuse('invalid_request', 'instruction-input');
}

const common = {
  kind: 'write',
  families: ['core'],
  bindSubject: () => 'core',
  authorize: (_ctx: StorageReadContext, { caller }: { readonly caller: StorageCaller }) =>
    caller.kind === 'core'
      ? { allowed: true as const, grant: caller }
      : { allowed: false as const, refusal: 'forbidden' as const },
  validateOutput: (value: unknown) => value as { readonly attemptId: string },
  answer: {
    requested: (_ctx: StorageReadContext, { attemptId }: { readonly attemptId: string }) =>
      attemptId,
    key: ({ attemptId }: { readonly attemptId: string }) => attemptId,
  },
  receipt: { mode: 'none' },
} as const;

function store({ tx }: StorageWriteContext, attemptId: string, obligations: Obligations): void {
  tx.run(
    'UPDATE scheduler_execution_attempts SET input_obligations_json = ? WHERE attempt_id = ?',
    JSON.stringify(obligations),
    attemptId
  );
}

export const instructionObligationOperations = defineOwnerStorageOperations('Execution', {
  /**
   * Holds an instruction before any contact with the Worker. The same one again changes nothing, and
   * another one under its Item is refused. Only an attempt that is open takes one.
   */
  hold: {
    ...common,
    op: 'execution.instruction.hold',
    validateInput: (payload: unknown): HoldInput => parse(HoldSchema, payload),
    handler: (ctx: StorageWriteContext, { attemptId, instruction }: HoldInput) => {
      const { turnId, phase, known } = readObligations(ctx.tx, attemptId);
      const same = known.inputs.find(({ itemId }) => itemId === instruction.itemId);
      if (same) {
        if (!isDeepStrictEqual(InstructionSchema.parse(same), instruction))
          refuse('conflict', 'instruction-identity');
        return { attemptId };
      }
      if (phase !== 'open' || turnId !== instruction.turnId)
        refuse('conflict', 'instruction-attempt-state');
      store(ctx, attemptId, {
        ...known,
        inputs: [...known.inputs, { ...instruction, evidence: null }],
      });
      return { attemptId };
    },
  },
  /**
   * Stores what ends the obligation. It can come after the end of the Turn or of the attempt. That the
   * Worker processed the input outweighs every other finding, and nothing replaces it.
   */
  conclude: {
    ...common,
    op: 'execution.instruction.conclude',
    validateInput: (payload: unknown): ConcludeInput => parse(ConcludeSchema, payload),
    handler: (ctx: StorageWriteContext, { attemptId, finding }: ConcludeInput) => {
      const { known } = readObligations(ctx.tx, attemptId);
      const input =
        known.inputs.find((candidate) =>
          finding.kind === 'consumed'
            ? submissionIdOf(candidate.itemId) === finding.submissionId
            : candidate.itemId === finding.itemId
        ) ?? refuse('recovery_required', 'instruction-unknown');
      if (finding.kind === 'consumed' && input.inputDigest !== finding.inputDigest)
        refuse('recovery_required', 'instruction-digest');
      if (input.evidence?.kind === 'consumed' || (input.evidence && finding.kind !== 'consumed'))
        return { attemptId };
      const recordedAt = ctx.now;
      const evidence: z.infer<typeof EvidenceSchema> =
        finding.kind === 'consumed'
          ? { kind: 'consumed', recordedAt }
          : {
              kind: 'not-delivered',
              decidedBy: finding.decidedBy,
              reason: finding.reason,
              recordedAt,
            };
      store(ctx, attemptId, {
        ...known,
        inputs: known.inputs.map((other) => (other === input ? { ...input, evidence } : other)),
      });
      return { attemptId };
    },
  },
});
