import type { TimelineItem } from '@openkit/app-api-schemas';

/**
 * One copy module for user-facing timeline strings.
 * Keys are the registry's copy keys plus the chrome the current screens render.
 */

export const timelineCopy = {
  'user-message': 'Message',
  'assistant-message': 'Answer',
  'assistant-message-earlier': 'Earlier note',
  reasoning: 'Reasoning summary',
  'context-summary': 'Continuation summary',
  'knowledge-injection': 'Sources used',
  'tool-call': 'Tool step',
  'command-execution': 'Command',
  'file-change': 'File change',
  'artifact-reference': 'Output',
  'approval-request': 'Decision',
  'approval-decision': 'Recorded decision',
  'user-input-request': 'Question',
  'user-input-response': 'Recorded answer',
  'agent-handoff': 'Started a task',
  status: 'Status',
  'status-info': 'Update',
  plan: 'Plan',
  'generative-ui-reference': 'Interactive result',
  'run-trigger': 'What started this run',
  'message-recorded': 'Message recorded',
  'run-outcome': 'Run outcome',
  'run-queued': 'Waiting to start',
  'phase-marker': 'Phase',
  environment: 'Environment',
  runStart: 'How this run started',
  runModel: 'Model',
  runModelUnavailable: 'unavailable',
  usageAtLeast: 'at least ',
  usageInput: 'input',
  usageOutput: 'output',
  usageTotal: 'total',
  usageCacheRead: 'cache read',
  usageCacheWrite: 'cache write',
  usageEstimated: 'estimated',
  usageLlm: 'llm',
  usageTool: 'tool',
  usageRuntime: 'runtime',
  usageStorage: 'storage',
  usageNetwork: 'network',
  usageTokens: 'tokens',
  usageUsd: 'usd',
  usageRequests: 'requests',
  usageSeconds: 'seconds',
  usageBytes: 'bytes',
  usageFiles: 'files',
  usageArtifacts: 'artifacts',
  usageToolCalls: 'tool calls',
  usageCapabilityCalls: 'capability calls',
  usageSandboxSessions: 'sandbox sessions',
  fallbackCall: '{bound}1 call used a fallback route',
  fallbackCalls: '{bound}{count} calls used a fallback route',
  'policy-attribute': 'Policy',
  'thread-event': 'Conversation update',
  'held-message': 'Waiting for this run to end',
  'digest-line': 'What changed',
  digestNeedsYouOne: '1 needs you',
  digestNeedsYou: '{count} need you',
  digestRunFinishedOne: '1 run finished',
  digestRunsFinished: '{count} runs finished',
  digestOutputOne: '1 output',
  digestOutputs: '{count} outputs',
  digestPlanStepOne: '1 plan step finished',
  digestPlanSteps: '{count} plan steps finished',
  digestProblemOne: '1 problem',
  digestProblems: '{count} problems',
  digestDecisionOne: '1 decision by someone else',
  digestDecisions: '{count} decisions by others',
  digestMessageOne: '1 new message',
  digestMessages: '{count} new messages',
  digestAtLeast: 'At least {line}',
  digestPartial:
    'These counts are a lower bound. Later history, large records, or further waiting items were not all counted.',
  runUnavailable: 'This run is not in this conversation.',
  requestUnavailable: 'This request is no longer available',
  selectedRun: 'Selected run',
  inspectorLabel: 'Run details',
  closeInspector: 'Close run details',
  stopRun: 'Stop run',
  stopConsequence: 'Finished steps and their effects stay. The step in progress is cut short.',
  stopFailed: "Couldn't stop this run.",
  runFailed: 'This run failed. Review the conversation before trying again.',
  runStopped: 'This run was stopped. Send starts a new run.',
  candidateNotAdded:
    'The candidate was not added. Finish the existing message, then select Use in the next run again.',
  stepsFold: '{count} steps',
  loadEarlier: 'Load earlier',
  loadLater: 'Load later',
  jumpToLatest: 'Jump to latest',
  newUpdates: '↓ {count} new',
  newSinceHere: 'New since you were here',
  stillNew: 'This run is still new.',
  unreadMark: 'Unread',
  openAllSteps: 'Open all steps',
  restricted: 'Restricted',
  showFullText: 'Show the full text',
  failedCount: '{count} failed',
  fileChanged: '{count} file changed',
  filesChanged: '{count} files changed',
  collectedFile: '{count} file',
  collectedFiles: '{count} files',
  earlierPlans: 'Earlier plans ({count})',
  inspectRun: 'Details',
  partialWork: 'Work',
  earlierMessages: 'Load earlier messages',
  seeDetails: 'See details',
  unknownEnd: "This did not finish. We can't tell whether it changed anything.",

  inspectRecordedRun: 'Inspect this run',

  runAccepted: 'Run accepted',
  runFailedTitle: 'Run failed',
  runStoppedTitle: 'Run stopped',
  runContinued: 'The run continued.',
  runEndedPlain: 'The run ended without success.',
  auditRecords: 'Audit records for this run',
  allowedByPolicy: 'Allowed by policy',
  deniedByPolicy: 'Denied by policy',
  planSegments: 'Plan progress',
  segmentSteps: '{title} · {count} steps',
  segmentsPartial: 'These counts are incomplete.',
  intervalMembersUnavailable: 'Interval members are unavailable.',
  approvedBy: 'Approved by {name}',
  deniedBy: 'Denied by {name}',
  answeredBy: 'Answered by {name}',
  executedResult: 'executed',
  notExecutedResult: 'not executed',
  closedWithoutDecision: 'Closed without a decision',
  policyActor: 'Repository push policy',
  fullSpecification: 'Full specification',
  generatedChip: 'Generated',
  someone: 'Someone',
  automationActor: 'Automation',
  actorNotRecorded: 'actor not recorded',
  identifiersHeading: 'Identifiers',
  skillsSupplied: 'Skills supplied',
  skillsSupplyExact: "Recorded in this run's exact environment package, not the current catalog.",
  skillLineageUnavailable: 'Skill lineage unavailable.',
  noSkillsSupplied: 'No Skills supplied.',
  selectionSourcePrefix: 'Selection source: ',
  selectionSourceNotRecorded: 'Selection source: Not recorded',
  rawOutputs: 'Raw outputs',
  contextSummaryMeta: 'Covers {count} earlier messages. Exact history remains available.',
  goalReserved: 'Reserved; this Task has not started.',
  protectedEntryFailed: 'This conversation could not be loaded.',
  statusPending: 'Waiting to start',
  statusRunning: 'Running',
  statusCompleted: 'Finished',
  statusInterrupted: 'Stopped',
  statusCancelled: 'Cancelled',
  statusFailed: 'Failed',
  statusUnknown: 'Status unavailable',
  needsYouRegion: 'Needs you',
  needsYouCount: '{count} need you',
  needsYouNext: 'Next: {title} ›',
  workIsWaiting: 'Work is waiting',
  workContinues: 'Work continues meanwhile',
  phoneNeedsMany: '{count} needs you',
  decisionSheet: 'Decision',
  stepsSheet: 'Steps',
  nextDecision: 'Next decision ({count} more) ›',
  closeSheet: 'Close',
  shortcutHelpTitle: 'Timeline shortcuts',
  shortcutHelp: 'Show timeline shortcuts',
  shortcutNextDecision: 'Next decision',
  shortcutLatestEntry: 'Latest entry',
  shortcutCatchUpDivider: 'New-entries divider',
  shortcutInactiveNote: 'Shortcuts do not run in the Composer or editable fields.',
  expandSheet: 'Expand',
  collapseSheet: 'Show less of this sheet',
  steer: 'Steer',
  steerUnavailable: "Steering isn't available yet.",
  exactEffectMissing:
    'Exact effect unavailable. Approval stays off until the full effect is shown.',
  showLess: 'Show less',
  runningCommand: 'Running a command',
  usingNamed: 'Using {name}',
  thinkingElapsed: 'Thinking · {elapsed}',
  workingElapsed: 'Working · {elapsed}',
  quietLine: 'Running {running} · no activity for {quiet}',
  workingQuiet: 'Working {running} · no activity for {quiet}',
  waitingForWorker: 'Waiting for a free worker',
  waitingPaused: 'Waiting · an administrator paused agent work',
  waitingNoHost: 'Waiting · no execution host is connected',
  waitingHostPlaces: 'Waiting for a free place to run',
  waitingEarlierWorker: 'Waiting for the earlier worker to finish',
  sandboxDrainNotice: 'This run is finishing because its shared Sandbox is closing.',
  waitingForYou: 'Waiting for you · {decisions}',
  oneDecision: '1 decision',
  nDecisions: '{count} decisions',
  stopping: 'Stopping…',
  stoppedWithCause: 'Stopped {ago}: {cause}',
  stoppedAgo: 'Stopped {ago}',
  failedWithCause: 'Failed {ago}: {cause}',
  failedAgo: 'Failed {ago}',
  cancelledWithCause: 'Cancelled {ago}: {cause}',
  cancelledAgo: 'Cancelled {ago}',
  lastKnown: 'last known: {status} at {time}',
  finishedAgo: 'Finished {ago}',
  planProgress: '{done} of {total} done',
  planNow: 'now: {step}',
  updatedAgo: 'Updated {ago}',
  taskObjective: 'Objective · {objective}',
  taskStatus: 'Status · {status}',
  unknownMark: '?',
  linkedTask: 'Linked task',
  reconnecting: 'Live updates paused · reconnecting',
  offlinePaused: 'Offline. Sending is paused.',
  offlineAt: 'Offline. You are seeing what loaded at {time}. Sending is paused.',
  serverBusy: 'OpenKit is busy. Retrying in {seconds} s.',
  outOfDate: 'This page is out of date. Reload to continue.',
  sending: 'Sending',
  notSent: "Couldn't send that message. Try again.",
  policyRefuses:
    "The Policy of this server doesn't let OpenKit answer in this conversation. Sending the message again won't help. An administrator can change the Policy in Settings, Administration.",
  policyUnusable:
    "OpenKit can't answer because the Policy of this server can't be used right now. Sending the message again won't help. An administrator has to check the Policy in Settings, Administration.",
  sendUnknown: "We couldn't confirm OpenKit received this. Check.",
  keepDraft: 'Your message stays here. You can send it when this run ends.',
  approving: 'Approving…',
  waitForDecision: 'Wait for this decision to finish.',
  approveConsequence: 'Lets this call run once.',
  denyConsequence: 'The call does not run.',
  answerConsequence: 'The agent receives your answer on its next run.',
  waitForStop: 'Wait for this run to stop.',
  staleReason: 'This is out of date, so this action is paused.',
  emptyTaskTitle: "This Task hasn't started yet.",
  emptyTaskHint: 'Its first run will appear here with its plan and progress.',
  emptyChatTitle: "This conversation hasn't started yet.",
  emptyChatHint: 'Messages you send will appear here, with each run and its progress.',
  hiddenCandidate: 'Candidate details are hidden until the current read succeeds.',
  dashboardRegionFailed: "Couldn't refresh this run.",
  deniedRead: "This conversation can't be shown.",
  retry: 'Retry',
  editDraft: 'Edit',
  checkSend: 'Check',
  reloadPage: 'Reload',
  statusWaiting: 'Waiting for you',
  partOfGoal: 'Part of Goal',
  goalEditConsequence:
    'This does not change running Tasks. The Coordinator reads it on its next wake.',
  approveBoardChangeConsequence: 'Applies this proposed set of card changes to the board.',
  acceptGoalConsequence: 'Accepts this completion. The Goal then closes, and no new Tasks start.',
  cancelGoalConsequence: 'Stops new work and asks running Tasks to stop. History stays.',
  cancelCardConsequence: "Asks this card's Task to stop. The card closes. History stays.",
  confirmCancel: 'Confirm cancel',
  keepGoal: 'Keep this Goal',
  missingTask: 'This Task is missing.',
  emptyGoalTitle: "The Coordinator's notes will appear here.",
  emptyGoalHint: 'Each run shows its board updates and handoffs.',
  inspectGoal: 'Details of the goal',
  goalBoard: 'Goal board',
  awaitingDecision: 'Awaiting a decision',
  decisionRecorded: 'Decision recorded',
} as const;

export type TimelineCopyKey = keyof typeof timelineCopy;

const BANNED_WORD = /\b(Turn|Item|AgentSession|Harness|AEP|CapabilityCall|Shard)\b/;
const BANNED_PHRASE = /Provider route|Policy revision/;
const IDENTIFIER =
  /\b(?:tu|th|it|itm|ws|art|usr)_[0-9a-z-]+\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

/** Problems in one user-facing string. Empty means the string passes U11. */
export function lintCopyText(text: string): string[] {
  const problems: string[] = [];
  if (BANNED_WORD.test(text) || BANNED_PHRASE.test(text)) problems.push(`banned word: ${text}`);
  if (IDENTIFIER.test(text)) problems.push(`identifier: ${text}`);
  return problems;
}

/** Lint shipped timeline copy, plus any extra strings a test plants. */
export function lintTimelineCopy(extra: readonly string[] = []): string[] {
  return [...Object.values(timelineCopy), ...extra].flatMap((text) => lintCopyText(text));
}

/** Fill a `{name}` slot. Values are numbers or already-linted labels, never raw ids. */
export function fillCopy(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(vars[key] ?? ''));
}

/** Plain label for a run status. Unknown values stay unlabeled. */
export function runStatusLabel(status: string | undefined): string {
  switch (status) {
    case 'pending':
      return timelineCopy.statusPending;
    case 'running':
      return timelineCopy.statusRunning;
    case 'completed':
      return timelineCopy.statusCompleted;
    case 'interrupted':
      return timelineCopy.statusInterrupted;
    case 'cancelled':
      return timelineCopy.statusCancelled;
    case 'failed':
      return timelineCopy.statusFailed;
    default:
      return timelineCopy.statusUnknown;
  }
}

/** Focus line for a linked run. The status is a plain word; the id stays off the line. */
export function selectedRunLabel(status: string | undefined): string {
  return `${timelineCopy.selectedRun} · ${runStatusLabel(status)}`;
}

const stepWords = {
  'context-summary': [
    'Summarizing the conversation',
    'Summarized the conversation',
    'Conversation summary',
  ],
  'knowledge-injection': ['Using Knowledge', 'Used Knowledge', 'Knowledge lookup'],
  'file-change': ['Changing a file', 'Changed a file', 'File change'],
  'tool-call': ['Using a tool', 'Used a tool', 'Tool call'],
  'command-execution': ['Running a command', 'Ran a command', 'Command'],
  reasoning: ['Thinking through the task', 'Thought through the task', 'Reasoning'],
} as const;

export function stepLabel({ type, status }: Pick<TimelineItem, 'type' | 'status'>) {
  if (!(type in stepWords)) return timelineCopy[type];
  const [active, done, subject] = stepWords[type as keyof typeof stepWords];
  switch (status) {
    case 'in_progress':
      return active;
    case 'completed':
      return done;
    case 'declined':
      return `${subject} was declined`;
    case 'failed':
      return `${subject} failed`;
  }
}
