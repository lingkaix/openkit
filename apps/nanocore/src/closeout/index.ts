/**
 * N13 SandboxCloseout: the one decision home for Sandbox incarnation closeout and attempt
 * release order. It decides only which existing owner step comes next; every proof stays with
 * its owner, which rechecks its own guard when called through the CloseoutOwners port.
 * N13 imports no owner module: composition builds the port.
 */
import {
  type CloseoutOwnerStep,
  type CloseoutWait,
  decideAttemptStep,
  decideExposureStep,
  decideIncarnationStep,
} from './decide.js';
import type { CloseoutEvidence, CloseoutKey } from './evidence.js';

export type {
  AttemptOperation,
  AttemptStep,
  CloseoutOperation,
  CloseoutOwnerStep,
  CloseoutStepKey,
  CloseoutWait,
  ExposureOperation,
  IncarnationOperation,
  IncarnationStep,
} from './decide.js';
export type * from './evidence.js';
export { decideAttemptStep, decideIncarnationStep };

/** The owner result of one step; a refusal means the owner's own guard did not admit it. */
export interface CloseoutOwnerResult {
  readonly outcome: 'applied' | 'refused';
}

/** The port that composition builds from the existing owners. */
export interface CloseoutOwners {
  readEvidence(key: CloseoutKey): Promise<CloseoutEvidence>;
  execute(step: CloseoutOwnerStep): Promise<CloseoutOwnerResult>;
}

/** Upper bound on evidence reads in one wake; each read follows at least one owner commit. */
const MAX_READS_PER_WAKE = 64;

interface TrackStep {
  readonly track: string;
  readonly fingerprint: string;
  readonly step: CloseoutOwnerStep | CloseoutWait | 'settled';
}

function tracksOf(evidence: CloseoutEvidence): TrackStep[] {
  const tracks: TrackStep[] = [];
  const incarnation = evidence.incarnation;
  if (incarnation !== null) {
    const { exposure, ...own } = incarnation;
    tracks.push({
      track: `incarnation:${incarnation.incarnationId}`,
      fingerprint: JSON.stringify(own),
      step: decideIncarnationStep(incarnation),
    });
    for (const sink of exposure) {
      tracks.push({
        track: `exposure:${sink.receiptId}`,
        fingerprint: JSON.stringify(sink),
        step: decideExposureStep(sink),
      });
    }
  }
  for (const attempt of evidence.attempts) {
    tracks.push({
      track: `attempt:${attempt.attemptId}`,
      fingerprint: JSON.stringify(attempt),
      step: decideAttemptStep(attempt),
    });
  }
  return tracks;
}

function subjectOf(track: string): string {
  return track.slice(track.indexOf(':') + 1);
}

/**
 * The one driver entry: a level-triggered reconcile over every consumer track of the key.
 * Each track advances from its own evidence, so one consumer's wait never holds another.
 * A step the owner refused, or applied without changing its verdict, is not repeated until
 * that track's evidence changes (K29); the wake then returns the first wait.
 */
export async function advanceCloseout(
  port: CloseoutOwners,
  key: CloseoutKey
): Promise<CloseoutWait | 'settled'> {
  const settledAt = new Map<string, { fingerprint: string; outcome: 'applied' | 'refused' }>();
  for (let read = 0; read < MAX_READS_PER_WAKE; read += 1) {
    const tracks = tracksOf(await port.readEvidence(key));
    let firstWait: CloseoutWait | null = null;
    let executed = false;
    for (const { track, fingerprint, step } of tracks) {
      if (step === 'settled') continue;
      if (!('op' in step)) {
        firstWait ??= step;
        continue;
      }
      const previous = settledAt.get(track);
      if (previous !== undefined && previous.fingerprint === fingerprint) {
        firstWait ??= {
          group: 3,
          owner: step.op,
          subject: subjectOf(track),
          missing:
            previous.outcome === 'refused'
              ? 'a changed fact after the owner refused'
              : 'a changed owner verdict after the owner applied',
          exit: 'driver-fact-change',
        };
        continue;
      }
      const result = await port.execute(step);
      settledAt.set(track, { fingerprint, outcome: result.outcome });
      executed = true;
    }
    if (!executed) return firstWait ?? 'settled';
  }
  return {
    group: 3,
    owner: 'closeout',
    subject: key.incarnationId ?? key.attemptId ?? '',
    missing: 'a settled owner state within one wake',
    exit: 'driver-fact-change',
  };
}
