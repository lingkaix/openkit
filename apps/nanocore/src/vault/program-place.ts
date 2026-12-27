import { readFileSync, readlinkSync } from 'node:fs';
import { type ActorRef, ActorRefSchema } from '@openkit/protocol';
import { z } from 'zod';

/** Holder place recorded on a `vault_use_records` row for a Worker execution Sandbox. */
export const WorkerHolderPlaceSchema = z
  .object({
    kind: z.literal('worker'),
    hostId: z.string().min(1),
    receiptStoreId: z.string().min(1),
    physicalEpoch: z.string().min(1),
    sandboxIncarnationId: z.string().min(1),
  })
  .strict();

export type WorkerHolderPlace = z.infer<typeof WorkerHolderPlaceSchema>;

/**
 * Holder place recorded on a `vault_use_records` row for a program of Core (for example a
 * channel connection child process). A record carried across a whole-deployment restore also
 * carries `restoreId`, which prevents automatic closure by matching the new Core's place.
 */
export const ProgramHolderPlaceSchema = z
  .object({
    kind: z.literal('program'),
    bootId: z.string().min(1),
    pidNamespace: z.string().min(1),
    initStartTime: z.string().min(1),
    restoreId: z.string().min(1).optional(),
  })
  .strict();

export type ProgramHolderPlace = z.infer<typeof ProgramHolderPlaceSchema>;

/** Closed union of known holder places persisted in `vault_use_records.holder_place_json`. */
export const VaultHolderPlaceSchema = z.discriminatedUnion('kind', [
  WorkerHolderPlaceSchema,
  ProgramHolderPlaceSchema,
]);

export type VaultHolderPlace = z.infer<typeof VaultHolderPlaceSchema>;

/**
 * Parses `/proc/1/stat` and extracts field 22 (`starttime`), handling arbitrary comm strings
 * containing spaces or parentheses by scanning from the last `)`.
 */
export function parseProcInitStartTime(statContent: string): string {
  const closeIdx = statContent.lastIndexOf(')');
  if (closeIdx < 0) {
    throw new Error('Malformed /proc/1/stat: missing closing parenthesis.');
  }
  const rest = statContent.slice(closeIdx + 1).trim();
  const fields = rest.split(/\s+/);
  // Field 3 (`state`) is index 0 after `)`; field 22 (`starttime`) is index 19.
  const startTime = fields[19];
  if (!startTime || !/^\d+$/.test(startTime)) {
    throw new Error('Malformed /proc/1/stat: missing numeric starttime field.');
  }
  return startTime;
}

let cachedProgramPlace: ProgramHolderPlace | null = null;
let testProgramPlaceOverride: ProgramHolderPlace | null = null;

/**
 * Reads the current Core process's system place once (boot ID, PID namespace, and PID 1 start
 * time). On non-Linux hosts where `/proc` is absent, fails closed with an explicit error unless a
 * caller supplies a place or test override.
 */
export function readCurrentProgramPlace(): ProgramHolderPlace {
  if (testProgramPlaceOverride) return testProgramPlaceOverride;
  if (cachedProgramPlace) return cachedProgramPlace;
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const pidNamespace = readlinkSync('/proc/self/ns/pid').trim();
  const initStartTime = parseProcInitStartTime(readFileSync('/proc/1/stat', 'utf8'));
  if (!bootId || !pidNamespace || !initStartTime) {
    throw new Error('Could not determine the Core program place from /proc.');
  }
  cachedProgramPlace = Object.freeze({
    kind: 'program',
    bootId,
    pidNamespace,
    initStartTime,
  });
  return cachedProgramPlace;
}

/** Test hook to simulate same-place or new-container Core restarts deterministically. */
export function setProgramPlaceForTest(place: ProgramHolderPlace | null): void {
  testProgramPlaceOverride = place;
}

/**
 * Whether a stored program holder place proves the program belongs to a different container/boot
 * than `current` (closing it automatically with `holder_end_proof = 'place'`).
 *
 * Returns `false` when the stored place carries `restoreId` (a whole-deployment restore record
 * may still be running in the earlier deployment and closes only by administrator declaration)
 * or when all three place fields still match `current` (same container/host without container isolation).
 */
export function isProgramPlaceEndedByRestart(
  recorded: ProgramHolderPlace,
  current: ProgramHolderPlace
): boolean {
  if (recorded.restoreId !== undefined) return false;
  return (
    recorded.bootId !== current.bootId ||
    recorded.pidNamespace !== current.pidNamespace ||
    recorded.initStartTime !== current.initStartTime
  );
}

/** Closed union of known holder end proofs stored in `vault_use_records.holder_end_proof`. */
export type VaultHolderEndProof =
  | { readonly kind: 'release' }
  | { readonly kind: 'later-epoch' }
  | { readonly kind: 'exit' }
  | { readonly kind: 'place' }
  | { readonly kind: 'not-followed' }
  | { readonly kind: 'declared'; readonly by: ActorRef };

const DeclaredHolderEndProofSchema = z
  .object({
    kind: z.literal('declared'),
    by: ActorRefSchema,
  })
  .strict();

const SIMPLE_HOLDER_END_PROOFS = new Set<Exclude<VaultHolderEndProof['kind'], 'declared'>>([
  'release',
  'later-epoch',
  'exit',
  'place',
  'not-followed',
]);

/** Serializes a known holder end proof into its canonical `holder_end_proof` text column value. */
export function encodeHolderEndProof(proof: VaultHolderEndProof): string {
  if (proof.kind === 'declared') {
    const validated = DeclaredHolderEndProofSchema.parse(proof);
    return JSON.stringify(validated);
  }
  return proof.kind;
}

/**
 * Parses `vault_use_records.holder_end_proof`. Returns `null` for absent or unknown proofs
 * so an unknown proof fails closed and keeps a holder open (`docs/core/retained-format-register.json`).
 */
export function parseHolderEndProof(raw: string | null | undefined): VaultHolderEndProof | null {
  if (raw == null || raw.length === 0) return null;
  if (SIMPLE_HOLDER_END_PROOFS.has(raw as Exclude<VaultHolderEndProof['kind'], 'declared'>)) {
    return { kind: raw as Exclude<VaultHolderEndProof['kind'], 'declared'> };
  }
  if (raw.startsWith('{')) {
    try {
      const parsed = DeclaredHolderEndProofSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Whether a `vault_use_records` row has a recognized end proof closing its holder. */
export function isHolderEndProofKnown(
  holderEndedAt: string | null | undefined,
  holderEndProof: string | null | undefined
): boolean {
  return Boolean(holderEndedAt) && parseHolderEndProof(holderEndProof) !== null;
}

/** Portable history makes no claim about when the holder ended at its source. */
export function isHolderOpenHere(use: {
  readonly holderEndedAt?: string | null | undefined;
  readonly holderEndProof?: string | null | undefined;
}): boolean {
  return (
    use.holderEndProof !== 'not-followed' &&
    !isHolderEndProofKnown(use.holderEndedAt, use.holderEndProof)
  );
}
