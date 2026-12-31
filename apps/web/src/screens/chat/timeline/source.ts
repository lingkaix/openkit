import type { ThreadTimelineInput, TimelineItem, TimelineRunEntry } from '@openkit/app-api-schemas';
import { groupItemsByTurn, type ThreadItem } from '../data';
import { fillCopy, timelineCopy } from './copy';
import { recordedFailureText } from './owner-error';
import { countSteps, isLongRun, outcomeLine, type StepStats, turnHeader } from './present';
export interface TimelineEntry {
  turnId: string;
  status?: TimelineRunEntry['status'];
  header: ReturnType<typeof turnHeader> | null;
  stats: StepStats;
  /** True for a running run, a run over 30 minutes, or a run with more than 100 steps. */
  long: boolean;
  outcome: { copyKey: 'run-outcome'; text: string } | null;
  planSegments?: TimelineRunEntry['planSegments'] | null;
  /**
   * Narrative and plan from the run that produced this entry.
   * Interval membership reads this owner. A dashboard projection omits it.
   */
  admittedRun?: {
    anchor?: ThreadTimelineInput['anchor'];
    id: string;
    narrative: TimelineRunEntry['narrative'];
    plan: TimelineItem | null;
  };
  /** Owner presentation from this exact run. Absence is not filled from another run. */
  errorPresentation?: NonNullable<TimelineRunEntry['error']>['presentation'] | null;
}

export interface TimelineTurn {
  agentId?: string | null;
  triggerSource?: { kind: string } | null;
  id: string;
  status: string;
  error?: { message?: string; presentation?: TimelineEntry['errorPresentation'] } | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export function runError(turn?: TimelineTurn, run?: TimelineRunEntry) {
  const recorded = run?.error?.presentation;
  return recorded?.class === 'unknown-outcome'
    ? recorded
    : (turn?.error?.presentation ?? recorded ?? null);
}

export interface ProjectedTimeline {
  entries: TimelineEntry[];
  groups: { turnId: string; items: ThreadItem[] }[];
}

/** Item-log groups plus historical failures for runs with no items. */
function groupsForTurns(
  items: ThreadItem[],
  turns: readonly TimelineTurn[] | undefined,
  latestTurnId: string | undefined,
  focusTurnId?: string | null
): { turnId: string; items: ThreadItem[] }[] {
  const groups = groupItemsByTurn(items);
  const orderedTurns = turns ?? [];
  const turnOrder = new Map(orderedTurns.map((turn, index) => [turn.id, index]));
  for (const [index, turn] of orderedTurns.entries()) {
    const historicalFailure =
      (turn.status === 'failed' || runError(turn)?.class === 'unknown-outcome') &&
      turn.id !== latestTurnId;
    if (
      (!historicalFailure && turn.id !== focusTurnId) ||
      groups.some((group) => group.turnId === turn.id)
    )
      continue;
    const next = groups.findIndex((group) => (turnOrder.get(group.turnId) ?? -1) > index);
    groups.splice(next < 0 ? groups.length : next, 0, { turnId: turn.id, items: [] });
  }
  return groups;
}

export function projectTimeline(input: {
  items: readonly ThreadItem[];
  turns?: readonly TimelineTurn[];
  latestTurnId?: string;
  focusTurnId?: string | null;
}): ProjectedTimeline {
  const items = [...input.items];
  const turns = input.turns ?? [];
  const byTurn = new Map(turns.map((turn) => [turn.id, turn]));
  const groups = groupsForTurns(items, turns, input.latestTurnId, input.focusTurnId);
  const entries = groups.map((group) => {
    const turn = byTurn.get(group.turnId);
    const stats = countSteps(group.items);
    const failed =
      turn?.status === 'failed' && turn.id !== input.latestTurnId
        ? recordedFailureText(turn.error, timelineCopy.runFailed)
        : null;
    const otherOutcome = failed || !turn ? null : outcomeLine(turn.status, turn.error?.message);
    return {
      turnId: group.turnId,
      header: turn ? turnHeader(turn, group.items) : null,
      stats,
      // TB2: exact segment counts are not on today's reads. `long` uses loaded steps and timestamps.
      long: isLongRun({
        status: turn?.status,
        startedAt: turn?.startedAt,
        completedAt: turn?.completedAt,
        stepCount: stats.stepCount,
      }),
      outcome: failed
        ? { copyKey: 'run-outcome' as const, text: failed }
        : otherOutcome
          ? { copyKey: 'run-outcome' as const, text: otherOutcome }
          : null,
    };
  });
  return {
    entries,
    groups,
  };
}

export function contextSummaryCopy(count: number): string {
  return fillCopy(timelineCopy.contextSummaryMeta, { count });
}
