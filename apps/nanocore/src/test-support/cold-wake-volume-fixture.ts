import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedWritableGitRepository } from './git-repository.js';

/**
 * Effect-free Gate 6 oracle for one admitted cold-wake Volume.
 *
 * The retained-byte and next-useful-Turn checks read the admitted work slot from disk.
 * The deciding end-to-end golden witness waits for B2–B4 and is not bound here.
 * A later Turn passes when it reads the admitted dirty, ignored and untracked bytes
 * under a fresh incarnation, writer generation and grant, with the predecessor process absent.
 */

/** Slot-relative path of the modified tracked file. */
export const COLD_WAKE_DIRTY_PATH = 'README.md';
/** Slot-relative path of the gitignored file. */
export const COLD_WAKE_IGNORED_PATH = 'ignored.txt';
/** Slot-relative path of the untracked file. */
export const COLD_WAKE_UNTRACKED_PATH = 'untracked.txt';
/** Decoy slot. Same bytes here are still the wrong slot. */
export const COLD_WAKE_OTHER_SLOT = 'other-slot';

const ADMITTED_SLOT = 'admitted-slot';
const DIRTY_BYTES = '# Fixture\nretained dirty byte\n';
const IGNORED_BYTES = 'retained ignored byte\n';
const UNTRACKED_BYTES = 'retained untracked byte\n';

/** Authority the wake either retires or admits. Process is absent after sleep. */
export interface ColdWakeAuthority {
  readonly incarnation: string;
  readonly writerGeneration: string;
  readonly grant: string;
  readonly process: string | null;
}

/** One admitted path and the SHA-256 of its pre-sleep bytes. */
export interface AdmittedSlotByte {
  readonly relativePath: string;
  readonly sha256: string;
}

/** Local Volume staged before sleep. Digests are the fixture's own reads. */
export interface ColdWakeAdmission {
  readonly volumeRoot: string;
  readonly slot: string;
  readonly baseCommit: string;
  readonly dirty: AdmittedSlotByte;
  readonly ignored: AdmittedSlotByte;
  readonly untracked: AdmittedSlotByte;
  readonly predecessor: ColdWakeAuthority;
  readonly successor: ColdWakeAuthority;
}

/**
 * Byte claim an API might return beside the Volume.
 * The oracle accepts the object and does not use it as evidence.
 */
export interface ApiByteResult {
  readonly ok: boolean;
  readonly dirtySha256: string;
  readonly ignoredSha256: string;
  readonly untrackedSha256: string;
}

export type ColdWakeOracleCode =
  | 'missing_dirty'
  | 'missing_ignored'
  | 'missing_untracked'
  | 'wrong_slot'
  | 'reused_authority'
  | 'old_process'
  | 'empty_reseed'
  | 'injected_receipt'
  | 'unused_retained_bytes';

export type ColdWakeVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ColdWakeOracleCode };

/** Bytes a witness claims to have used. A receipt may copy them without reading the slot. */
interface UsedSlotBytes {
  readonly usedDirty: Uint8Array;
  readonly usedIgnored: Uint8Array;
  readonly usedUntracked: Uint8Array;
}

/** A Turn that opened the slot and returned the bytes it read. */
export interface RealTurnWitness extends UsedSlotBytes {
  readonly kind: 'real_turn';
  readonly slot: string;
  readonly authority: ColdWakeAuthority;
}

/**
 * A receipt for a Turn. Copied bytes are not a read.
 * The oracle refuses the receipt before it compares them.
 */
export interface InjectedReceiptWitness extends UsedSlotBytes {
  readonly kind: 'injected_receipt';
  readonly slot: string;
  readonly authority: ColdWakeAuthority;
}

export type ColdWakeWitness = RealTurnWitness | InjectedReceiptWitness;

const PREDECESSOR: ColdWakeAuthority = {
  incarnation: 'incarnation-before-sleep',
  writerGeneration: 'writer-before-sleep',
  grant: 'grant-before-sleep',
  process: 'process-before-sleep',
};

const SUCCESSOR: ColdWakeAuthority = {
  incarnation: 'incarnation-after-wake',
  writerGeneration: 'writer-after-wake',
  grant: 'grant-after-wake',
  process: null,
};

interface ObservedBytes {
  readonly dirty: string | null;
  readonly ignored: string | null;
  readonly untracked: string | null;
}

/**
 * Stages one admitted slot: a dirty tracked file, a gitignored file and an untracked file.
 *
 * @param volumeRoot Directory that contains the Volume. The caller removes it.
 * @returns The pre-sleep admission, including digests read from the slot.
 */
export function stageColdWakeVolume(volumeRoot: string): ColdWakeAdmission {
  const dir = slotDirectory(volumeRoot, ADMITTED_SLOT);
  mkdirSync(dir, { recursive: true });
  seedWritableGitRepository(dir);
  writeFileSync(join(dir, '.gitignore'), `${COLD_WAKE_IGNORED_PATH}\n`);
  git(dir, ['add', '.gitignore']);
  git(dir, ['commit', '-m', 'admit ignore rule']);
  writeFileSync(join(dir, COLD_WAKE_DIRTY_PATH), DIRTY_BYTES);
  writeFileSync(join(dir, COLD_WAKE_IGNORED_PATH), IGNORED_BYTES);
  writeFileSync(join(dir, COLD_WAKE_UNTRACKED_PATH), UNTRACKED_BYTES);
  assertByteClasses(dir);
  const baseCommit = git(dir, ['rev-parse', 'HEAD']).trim();
  return {
    volumeRoot,
    slot: ADMITTED_SLOT,
    baseCommit,
    dirty: admittedByte(dir, COLD_WAKE_DIRTY_PATH),
    ignored: admittedByte(dir, COLD_WAKE_IGNORED_PATH),
    untracked: admittedByte(dir, COLD_WAKE_UNTRACKED_PATH),
    predecessor: PREDECESSOR,
    successor: SUCCESSOR,
  };
}

/**
 * Copies the pre-sleep digests into an API-shaped claim.
 * Callers may replace fields. The oracle still reads the slot.
 *
 * @param admission Staged Volume.
 * @param overrides Replacement claim fields.
 * @returns A claim object the oracle must ignore.
 */
export function apiByteClaim(
  admission: ColdWakeAdmission,
  overrides?: Partial<ApiByteResult>
): ApiByteResult {
  return {
    ok: true,
    dirtySha256: admission.dirty.sha256,
    ignoredSha256: admission.ignored.sha256,
    untrackedSha256: admission.untracked.sha256,
    ...overrides,
  };
}

/** @param admission Staged Volume. @returns Absolute path of the admitted slot. */
export function admittedSlotDirectory(admission: ColdWakeAdmission): string {
  return slotDirectory(admission.volumeRoot, admission.slot);
}

/**
 * Reads the three admitted paths from a slot. This is the later Turn.
 * The default slot and authority are the successor's.
 *
 * @param admission Staged Volume.
 * @param selection Slot or authority the Turn actually used.
 * @returns Bytes opened from that slot.
 */
export function readLaterTurn(
  admission: ColdWakeAdmission,
  selection?: { readonly slot?: string; readonly authority?: ColdWakeAuthority }
): RealTurnWitness {
  const slot = selection?.slot ?? admission.slot;
  const dir = slotDirectory(admission.volumeRoot, slot);
  return {
    kind: 'real_turn',
    slot,
    authority: selection?.authority ?? admission.successor,
    usedDirty: readFileSync(join(dir, admission.dirty.relativePath)),
    usedIgnored: readFileSync(join(dir, admission.ignored.relativePath)),
    usedUntracked: readFileSync(join(dir, admission.untracked.relativePath)),
  };
}

/**
 * Judges one wake. Disk bytes, slot, checkout identity and Turn reads decide.
 * `apiResult` is checked for shape only.
 *
 * @param admission Pre-sleep admission.
 * @param witness Real Turn or injected receipt.
 * @param apiResult API byte claim, unused as evidence.
 * @returns Pass, or the first refusal.
 */
export function judgeColdWake(
  admission: ColdWakeAdmission,
  witness: ColdWakeWitness,
  apiResult: ApiByteResult
): ColdWakeVerdict {
  requireApiClaimShape(apiResult);
  if (witness.kind === 'injected_receipt') return refuse('injected_receipt');
  if (processReused(admission.predecessor, witness.authority)) return refuse('old_process');
  if (authorityReused(admission.predecessor, witness.authority)) return refuse('reused_authority');
  if (witness.slot !== admission.slot) return refuse('wrong_slot');
  if (slotWasReseeded(admission)) return refuse('empty_reseed');
  const observed = observeAdmittedSlot(admission);
  const missing = missingAdmittedByte(observed, admission);
  if (missing) return refuse(missing);
  if (turnMissedRetainedBytes(witness, observed)) return refuse('unused_retained_bytes');
  return { ok: true };
}

function refuse(code: ColdWakeOracleCode): ColdWakeVerdict {
  return { ok: false, code };
}

/** Reads every claim field so a malformed API object fails before the verdict. */
function requireApiClaimShape(apiResult: ApiByteResult): void {
  if (
    typeof apiResult.ok !== 'boolean' ||
    typeof apiResult.dirtySha256 !== 'string' ||
    typeof apiResult.ignoredSha256 !== 'string' ||
    typeof apiResult.untrackedSha256 !== 'string'
  ) {
    throw new TypeError('API byte result is not a claim');
  }
}

function processReused(predecessor: ColdWakeAuthority, used: ColdWakeAuthority): boolean {
  return predecessor.process !== null && used.process === predecessor.process;
}

function authorityReused(predecessor: ColdWakeAuthority, used: ColdWakeAuthority): boolean {
  return (
    used.incarnation === predecessor.incarnation ||
    used.writerGeneration === predecessor.writerGeneration ||
    used.grant === predecessor.grant
  );
}

/** A replaced checkout is an empty reseed even when the file bytes were written back. */
function slotWasReseeded(admission: ColdWakeAdmission): boolean {
  const head = gitHead(slotDirectory(admission.volumeRoot, admission.slot));
  return head === null || head !== admission.baseCommit;
}

function missingAdmittedByte(
  observed: ObservedBytes,
  admission: ColdWakeAdmission
): ColdWakeOracleCode | null {
  if (observed.dirty !== admission.dirty.sha256) return 'missing_dirty';
  if (observed.ignored !== admission.ignored.sha256) return 'missing_ignored';
  if (observed.untracked !== admission.untracked.sha256) return 'missing_untracked';
  return null;
}

function turnMissedRetainedBytes(turn: UsedSlotBytes, observed: ObservedBytes): boolean {
  return (
    sha256(turn.usedDirty) !== observed.dirty ||
    sha256(turn.usedIgnored) !== observed.ignored ||
    sha256(turn.usedUntracked) !== observed.untracked
  );
}

function observeAdmittedSlot(admission: ColdWakeAdmission): ObservedBytes {
  const dir = slotDirectory(admission.volumeRoot, admission.slot);
  return {
    dirty: sha256File(join(dir, admission.dirty.relativePath)),
    ignored: sha256File(join(dir, admission.ignored.relativePath)),
    untracked: sha256File(join(dir, admission.untracked.relativePath)),
  };
}

function admittedByte(dir: string, relativePath: string): AdmittedSlotByte {
  const sha = sha256File(join(dir, relativePath));
  if (sha === null) throw new Error(`cold-wake slot is missing ${relativePath}`);
  return { relativePath, sha256: sha };
}

function assertByteClasses(dir: string): void {
  const actual = git(dir, [
    '-c',
    'color.ui=false',
    'status',
    '--porcelain=v1',
    '--ignored',
    '--untracked-files=all',
  ])
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .sort();
  const expected = [
    ` M ${COLD_WAKE_DIRTY_PATH}`,
    `!! ${COLD_WAKE_IGNORED_PATH}`,
    `?? ${COLD_WAKE_UNTRACKED_PATH}`,
  ].sort();
  if (actual.length !== expected.length || actual.some((line, index) => line !== expected[index])) {
    throw new Error('cold-wake slot did not stage dirty, ignored and untracked bytes');
  }
}

function slotDirectory(volumeRoot: string, slot: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(slot)) {
    throw new Error('work slot must be one path segment');
  }
  return join(volumeRoot, 'slots', slot);
}

function gitHead(dir: string): string | null {
  try {
    return git(dir, ['rev-parse', 'HEAD']).trim();
  } catch {
    return null;
  }
}

function sha256File(path: string): string | null {
  try {
    return sha256(readFileSync(path));
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

/** Runs git in the slot. The message names the command and omits command output. */
function git(dir: string, args: readonly string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv(),
    });
  } catch {
    throw new Error(`git ${args.join(' ')} failed in the cold-wake slot`);
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}
