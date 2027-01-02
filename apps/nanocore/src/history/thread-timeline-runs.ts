import type { TimelineItem, TimelineRunEntry } from '@openkit/app-api-schemas';
import type { ItemType } from '@openkit/protocol';
import { readTurnInterruptAudit } from '../audit-events.js';
import { boundedJsonText } from '../bounded-read-text.js';
import { readTurnUsageInTx } from '../capability/gateway-storage.js';
import { countTurnCollectedFilesInTx } from '../files/workspace-candidate-diff.js';
import {
  projectTurnErrorPresentation,
  turnErrorInspectAction,
} from '../turns/turn-error-presentation.js';
import { gateItemId } from './gate-records.js';
import type { TurnRow } from './history-records.js';
import { isThreadItemSourceType } from './thread-item-body.js';
import { encodeCursor } from './thread-timeline-cursor.js';
import { jsonBytes, presentNamedItem } from './thread-timeline-items.js';
import {
  countItems,
  countSteps,
  END,
  type ItemPlace,
  itemsAround,
  readItemPlace,
  readItemPlaces,
  readPlacedItem,
  readPlanRevisions,
  type TimelineReader,
  typesOf,
} from './thread-timeline-windows.js';

/** From here on a run shows its notes, because its story is too long to read in full. */
const LONG_RUN = { durationMs: 1_800_000, steps: 100 } as const;
const NOTES = 3;
const NARRATIVE_ITEMS = 24;

/** Steps whose type says what they did. The others name a record with its own audience. */
const openStepTypes = (reader: TimelineReader) =>
  typesOf(reader, 'step').filter((type) => !isThreadItemSourceType(type));

/** Presents one run: its state, the newest part of its story, its plan and its numbers. */
export function presentRun(reader: TimelineReader, row: TurnRow, budget: number): TimelineRunEntry {
  const { turn } = row;
  const newest = (types: readonly ItemType[], limit: number) =>
    readItemPlaces(reader, turn.id, types, { side: 'before', boundary: END, limit });
  const statistics = readStatistics(reader, turn.id);
  const long =
    turn.status === 'running' ||
    (turn.durationMs ?? 0) >= LONG_RUN.durationMs ||
    statistics.steps > LONG_RUN.steps;

  const storyTypes = typesOf(reader, 'narrative');
  const answers = newest(['assistant-message'], NOTES + 1);
  const final = turn.status === 'completed' ? answers.at(-1) : undefined;
  const notes = long ? answers.filter((place) => place !== final).slice(-NOTES) : [];
  const [plan] = newest(['plan'], 1);
  const recent = newest(
    storyTypes.filter((type) => type !== 'plan'),
    NARRATIVE_ITEMS
  );

  const entry: TimelineRunEntry = {
    id: turn.id,
    admissionOrder: row.admissionOrder,
    status: turn.status,
    triggerActor: turn.triggerActor,
    agentId: turn.agentId ?? null,
    triggerSource: turn.triggerSource
      ? {
          kind: boundedJsonText(turn.triggerSource.kind, 80),
          summary: turn.triggerSource.summary
            ? boundedJsonText(turn.triggerSource.summary, 512)
            : null,
        }
      : null,
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
    durationMs: turn.durationMs,
    error: presentError(reader, row, budget),
    long,
    narrative: [],
    plan: null,
    noteItemIds: [],
    finalItemId: null,
    narrativeCursor: null,
    statistics,
    planSegments: readPlanSegments(reader, turn.id, clamp(budget / 3, 128, 1536)),
    interruptedBy: readInterruption(reader, row),
    restrictedReferences: false,
    ...readUsage(reader, row),
  };

  // The answer, the notes and the plan come first; the rest of the story takes what is left.
  const chosen = [...(final ? [final] : []), ...notes];
  const { interruptedBy } = entry;
  const stopper = interruptedBy.visibility === 'available' ? interruptedBy.actor : null;
  const stopperName = reader.names.missing(stopper ? [stopper] : []);
  reader.names.add(stopperName);
  let left = Math.max(512, budget - jsonBytes(entry) - jsonBytes(stopperName) - 128);
  const share = left / Math.max(1, chosen.length + (plan ? 1 : 0) + Math.min(3, recent.length));
  const allowance = clamp(share, 384, 4608);
  const present = (place: ItemPlace): TimelineItem | null => {
    const item = readPlacedItem(reader, place.itemId);
    if (!reader.mayRead(item)) {
      entry.restrictedReferences = true;
      return null;
    }
    const itemBudget = Math.min(allowance, left);
    const { shown, newNames, bytes } = presentNamedItem(reader, item, itemBudget, left, place);
    if (bytes > left) return null;
    left -= bytes;
    reader.names.add(newNames);
    return shown;
  };

  const story = new Map<ItemPlace, TimelineItem>();
  const add = (place: ItemPlace) => {
    const shown = present(place);
    if (shown) story.set(place, shown);
  };
  for (const place of chosen) add(place);
  if (plan) entry.plan = present(plan);
  const isChosen = new Set(chosen.map(({ itemId }) => itemId));
  for (const place of recent.toReversed()) {
    if (story.size >= NARRATIVE_ITEMS || isChosen.has(place.itemId)) continue;
    add(place);
    // What a person approved is only half told without what became of it, which counts as a step.
    const end = story.has(place) ? endOfApprovedCall(reader, place) : undefined;
    if (end && story.size < NARRATIVE_ITEMS) add(end);
  }

  const shown = [...story.keys()].sort((left, right) => left.sequence - right.sequence);
  entry.narrative = shown.map((place) => story.get(place)!);
  entry.noteItemIds = notes.filter((note) => story.has(note)).map(({ itemId }) => itemId);
  entry.finalItemId = final && story.has(final) ? final.itemId : null;
  const { before } = itemsAround(reader, turn.id, storyTypes, shown);
  entry.narrativeCursor =
    before === null
      ? null
      : encodeCursor({
          view: 'items',
          threadId: reader.threadId,
          turnId: turn.id,
          placement: 'narrative',
          side: 'before',
          boundary: before,
          limit: 50,
        });
  return entry;
}

/** Where the run says what became of the call that this decision approved. */
function endOfApprovedCall(reader: TimelineReader, place: ItemPlace): ItemPlace | undefined {
  if (place.type !== 'approval-decision') return undefined;
  const decision = readPlacedItem(reader, place.itemId);
  if (decision.type !== 'approval-decision') return undefined;
  const end = readItemPlace(reader, gateItemId(decision.approvalRequestId, 'disposition'));
  return end?.type === 'tool-call' && end.turnId === place.turnId ? end : undefined;
}

function clamp(value: number, least: number, most: number): number {
  return Math.max(least, Math.min(most, Math.floor(value)));
}

function presentError(
  { owner, threadId }: TimelineReader,
  { turn }: TurnRow,
  budget: number
): TimelineRunEntry['error'] {
  if (!turn.error) return null;
  const { code, message } = turn.error;
  return {
    presentation: projectTurnErrorPresentation(
      turn.error,
      turnErrorInspectAction({ workspaceId: owner.workspaceId, threadId, turnId: turn.id })
    ),
    code: code ? boundedJsonText(code, 256) : null,
    message: boundedJsonText(message, clamp(budget / 4, 128, 4096)),
  };
}

/** Counts collected Worker file changes attributed to one Turn (N2 + N4-B2). */
function collectedFilesChangedCount(reader: TimelineReader, turnId: string): number {
  return countTurnCollectedFilesInTx(
    reader.tx,
    reader.owner.workspaceId,
    reader.threadId,
    turnId,
    reader.canReadThread,
    {
      coreTx: reader.coreTx,
      nanohostTx: reader.nanohostTx,
      nanohostUnavailable: reader.nanohostUnavailable,
    }
  );
}

/** Counts Items. A type that names another record is left out, and the numbers then say so. */
function readStatistics(reader: TimelineReader, turnId: string): TimelineRunEntry['statistics'] {
  const { all, failed } = countItems(reader, turnId);
  const stepTypes = openStepTypes(reader);
  const sum = (counts: ReadonlyMap<ItemType, number>, types: readonly ItemType[]) =>
    types.reduce((total, type) => total + (counts.get(type) ?? 0), 0);
  const open = [...all].filter(([type]) => !isThreadItemSourceType(type));
  return {
    steps: sum(all, stepTypes),
    failedStepCount: sum(failed, stepTypes),
    failedCommandCount: sum(failed, ['command-execution']),
    filesChanged: sum(all, ['file-change']),
    collectedFilesChanged: collectedFilesChangedCount(reader, turnId),
    messages: sum(all, ['user-message', 'assistant-message']),
    itemCounts: Object.fromEntries(open),
    coverage: open.length < all.size ? 'partial' : 'complete',
  };
}

/** Who stopped a run. Only a reader of the audit may know it. */
function readInterruption(
  reader: TimelineReader,
  { turn }: TurnRow
): TimelineRunEntry['interruptedBy'] {
  if (!reader.mayReadAudit) return { visibility: 'restricted' };
  const event =
    turn.status === 'interrupted'
      ? readTurnInterruptAudit(reader.tx, reader.owner.workspaceId, reader.threadId, turn.id)
      : null;
  return { visibility: 'available', actor: event?.actor ?? null };
}

/** What a run used. Only a reader of the audit may know it, as for the usage page. */
function readUsage(
  { tx, owner, threadId, mayReadAudit }: TimelineReader,
  { turn }: TurnRow
): Pick<TimelineRunEntry, 'usage' | 'fallback'> {
  if (!mayReadAudit) return { usage: null, fallback: null };
  const { workspaceId } = owner;
  const ended = turn.completedAt !== null;
  return readTurnUsageInTx(tx, { workspaceId, threadId, turnId: turn.id, ended });
}

type PlanSegments = NonNullable<TimelineRunEntry['planSegments']>;

/** Plan revisions that the segments of one run are made from, and segments in one answer. */
const PLAN_LIMITS = { revisions: 10, segments: 8 } as const;

/** Shows how many steps a run made while each step of its plan was the one in progress. */
function readPlanSegments(reader: TimelineReader, turnId: string, budget: number): PlanSegments {
  const found = readPlanRevisions(reader, turnId, { limit: PLAN_LIMITS.revisions + 1 });
  let partial = found.length > PLAN_LIMITS.revisions;
  const segments: PlanSegments['segments'] = [];
  let current: PlanSegments['segments'][number] | undefined;
  for (const { sequence, revision, plan } of found.slice(-PLAN_LIMITS.revisions)) {
    const active = plan.steps.filter(({ status }) => status === 'in_progress');
    if (active.length > 1) partial = true;
    const step = active.length === 1 ? active[0] : undefined;
    if (current && step && current.planItemId === plan.id && current.stepId === step.id) continue;
    if (current) current.endSequence = sequence;
    current = undefined;
    if (!step) continue;
    if (Buffer.byteLength(step.id) > 128) {
      partial = true;
      continue;
    }
    current = {
      planItemId: plan.id,
      planRevision: revision,
      stepId: step.id,
      title: boundedJsonText(step.title, 256),
      startSequence: sequence,
      endSequence: null,
      steps: 0,
    };
    segments.push(current);
  }
  for (const segment of segments) {
    const { startSequence, endSequence } = segment;
    const count = (types: readonly ItemType[]) =>
      countSteps(reader, turnId, startSequence, endSequence, types);
    segment.steps = count(openStepTypes(reader));
    if (count(typesOf(reader, 'step')) > segment.steps) partial = true;
  }
  const answer = (): PlanSegments => ({ segments, coverage: partial ? 'partial' : 'complete' });
  while (
    segments.length > PLAN_LIMITS.segments ||
    (segments.length > 0 && jsonBytes(answer()) > budget)
  ) {
    segments.shift();
    partial = true;
  }
  return answer();
}
