/**
 * Worker adapter measurements at a0f73c80b (2026-12-12 UTC). These profiles grant no admission.
 * The measured image pinned Codex 0.169.0, OpenCode 2.3.0, patched Pi 1.5.2 and dsh 0.2.1-rc.5.
 * Lines are relative to this directory except host.ts and outcome.ts in packages/pi-runtime-host/src.
 * Prompt submission and insertion receipts are separate. Updates exclude uninterpreted raw bytes.
 * MCP rows cover Harness supply. Drain blocks new sessions and Turns (../harness.ts:293,574).
 * Exact interrupt measures Turn targeting and settlement.
 * Registered adapters declare best-effort Worker stop (../adapter-registry.ts:317-319).
 */
import type { AcpV2Profile } from './acp-v2.js';

export const codexAcpV2Profile = {
  spec: 'acp-v2.0.0-beta.7',
  runtimeInterface: 'native',
  features: {
    'session/new': { level: 'native', via: 'codex.ts:1352-1364 thread/start with persistence' },
    'session/resume': {
      level: 'native',
      via: 'codex.ts:792-829 thread/read then thread/resume by ID',
    },
    'session/close': {
      level: 'native',
      via: 'codex.ts:723-762 idle thread/read, orderly host stop and unchanged rollout',
    },
    'session/prompt': { level: 'native', via: 'codex.ts:1122-1129 turn/start with text' },
    // codex.ts:1122-1130 sends no key on turn/start. The client message ID at 1201 is for steer.
    'session/prompt.idempotencyKey': { level: 'absent' },
    'session/prompt.messageId': {
      level: 'lossy',
      via: 'codex.ts:1146-1168 turn/start acknowledges a Turn ID',
      loss: 'No user message ID is matched to the original input.',
    },
    'session/cancel': { level: 'native', via: 'codex.ts:1243-1251 turn/interrupt' },
    'state_update.state': {
      level: 'lossy',
      via: 'codex.ts:1461-1484 inProgress or terminal Turn status',
      loss: 'Turn status omits session-wide requires_action and visibility changes.',
    },
    'state_update.stopReason': {
      level: 'native',
      via: 'codex.ts:1656-1684 turn/completed status and error (context limit at codex.ts:250)',
    },
    'state_update.background': {
      level: 'lossy',
      via: '../codex-runtime-capture.ts:337-352 reachable child rollouts',
      loss: 'Observed descendants cannot identify all work still running in the background.',
    },
    agent_message: {
      level: 'lossy',
      via: 'codex.ts:432-435 final agentMessage text and ../codex-runtime-capture.ts:628-635 snapshots',
      loss: 'The final candidate excludes commentary and partial answers. Capture omits live deltas.',
    },
    // codex.ts:432 and ../codex-runtime-provenance.ts:854-870 select assistant text, excluding reasoning.
    agent_thought: { level: 'absent' },
    tool_call_update: {
      level: 'lossy',
      via: '../codex-runtime-provenance.ts:872-895 rollout calls and outputs',
      loss: 'An output marks completion without distinguishing tool failure.',
    },
    // codex.ts:1628 filters out command output deltas. Shell results remain tool output.
    terminal_update: { level: 'absent' },
    // codex.ts:1628 ignores turn/plan/updated.
    plan_update: { level: 'absent' },
    // codex.ts:1624-1628 handles account rate limits and skips token usage notifications.
    usage_update: { level: 'absent' },
    compaction_update: {
      level: 'lossy',
      via: 'codex-inference-runtime-hint.ts:87-124 request_kind=compaction',
      loss: 'The request identifies the phase without a summary or a completion result.',
    },
    'session/request_permission': {
      level: 'native',
      via: 'codex-app-server.ts:117-133 automatic decisions on supported approval requests',
    },
    'elicitation/create': {
      level: 'lossy',
      via: 'codex-app-server.ts:123-128 mcpServer/elicitation/request',
      loss: 'Automatic accept or cancel supplies no form values.',
    },
    // codex.ts:375-382 supplies URLs only. Authored local stdio is separate (codex.test.ts:2881).
    'session.mcp.stdio': { level: 'absent' },
    'session.mcp.http': { level: 'native', via: 'codex.ts:375-382 MCP URL and HTTP headers' },
    'session/set_config_option': {
      level: 'lossy',
      via: 'codex.ts:1126-1129 turn/start model and effort',
      loss: 'Per-Turn overrides give no session option readback (codex.ts:1592).',
    },
  },
  beyondAcp: {
    'turn-bound-terminal': {
      level: 'native',
      via: 'codex.ts:1639-1656 thread and Turn IDs, early reply check at codex.ts:1162',
    },
    'completion-distinguished': {
      level: 'native',
      via: 'codex.ts:250-277 separates completed, interrupted, failed and length',
    },
    'exact-turn-steer': {
      level: 'native',
      via: 'codex.ts:1195-1218 turn/steer expectedTurnId and matching reply',
    },
    'exact-turn-interrupt': {
      level: 'native',
      via: 'codex.ts:1243-1258 turn/interrupt(threadId, turnId) then settlement or host stop',
    },
    drain: { level: 'native', via: '../harness.ts:270-275 harness.drain' },
  },
} as const satisfies AcpV2Profile;

export const opencodeAcpV2Profile = {
  spec: 'acp-v2.0.0-beta.7',
  runtimeInterface: 'native',
  features: {
    'session/new': { level: 'native', via: 'opencode.ts:1611-1619 session.create and ID check' },
    'session/resume': {
      level: 'native',
      via: 'opencode.ts:1645-1664 retained work check and opencode.ts:1602-1608 session.get by ID',
    },
    'session/close': {
      level: 'native',
      via: 'opencode.ts:459-502 idle server stdin EOF, graceful exit and stream drain',
    },
    'session/prompt': { level: 'native', via: 'opencode.ts:935-942 session.prompt with text' },
    // opencode.ts:936 supplies only sessionID and text. The server assigns the ID.
    'session/prompt.idempotencyKey': { level: 'absent' },
    'session/prompt.messageId': {
      level: 'native',
      via: 'opencode.ts:938-942 prompt ID matched later to a user row at opencode.ts:2348-2351',
    },
    'session/cancel': { level: 'native', via: 'opencode.ts:1234-1242 session.interrupt' },
    'state_update.state': {
      level: 'lossy',
      via: 'opencode.ts:2188-2218 polls session.get for idle and checks pending requests',
      loss: 'Polling can miss transitions between reads.',
    },
    'state_update.stopReason': {
      level: 'native',
      via: 'opencode.ts:2617-2668 idle outcome checked against session.get and assistant finish',
    },
    'state_update.background': {
      level: 'lossy',
      via: 'opencode.ts:2021-2047 bounded session.list by parentID',
      loss: 'Child discovery cannot establish which jobs remain active (opencode.ts:1981).',
    },
    agent_message: {
      level: 'lossy',
      via: 'opencode.ts:2494-2513 assistant text snapshots keyed by message ID',
      loss: 'Polling loses intermediate changes between snapshots.',
    },
    // opencode.ts:2486 explicitly excludes reasoning from semantic capture.
    agent_thought: { level: 'absent' },
    tool_call_update: {
      level: 'lossy',
      via: 'opencode.ts:2533-2584 tool ID, status, arguments and result snapshots',
      loss: 'Polling can skip intermediate tool phases.',
    },
    // opencode.ts:2422-2431 reduces shell rows to type and ID with empty text.
    terminal_update: { level: 'absent' },
    plan_update: {
      level: 'unknown',
      probe:
        'Check whether a todo edit survives opencode.ts:2553-2584 with ordered entries and status.',
    },
    // opencode.ts:2467-2477 projects assistant finish, identity, errors, text and tools only.
    usage_update: { level: 'absent' },
    compaction_update: {
      level: 'lossy',
      via: 'opencode.ts:2423-2431 compaction message type and ID',
      loss: 'The parsed row drops the summary and carries no progress.',
    },
    'session/request_permission': {
      level: 'native',
      via: 'opencode.ts:2261-2273 permission.list and permission.reply with once by default',
    },
    'elicitation/create': {
      level: 'lossy',
      via: 'opencode.ts:2275-2282 session.form.list and session.form.cancel',
      loss: 'Every form is cancelled without collecting answers.',
    },
    // opencode.ts:1884-1899 adds managed servers as remote URLs only.
    'session.mcp.stdio': { level: 'absent' },
    'session.mcp.http': { level: 'native', via: 'opencode.ts:1887-1908 mcp.add and mcp.list' },
    'session/set_config_option': {
      level: 'native',
      via: 'opencode.ts:847-894 session.switchModel and session.get check model and variant',
    },
  },
  beyondAcp: {
    'turn-bound-terminal': {
      level: 'native',
      via: 'opencode.ts:2598-2623 admitted user ID, no intervening user and one matching final idle',
    },
    'completion-distinguished': {
      level: 'native',
      via: 'opencode.ts:2624-2668 consistent success, length, failure or interruption',
    },
    // opencode-native.test.ts:175 checks that the returned Turn exposes no steer hook.
    'exact-turn-steer': { level: 'absent' },
    'exact-turn-interrupt': {
      level: 'lossy',
      via: 'opencode.ts:1226-1242 active guard and collection, reuse waits at opencode.ts:1189-1190',
      loss: 'session.interrupt names only the session. The server receives no expected execution ID.',
    },
    drain: { level: 'native', via: '../harness.ts:270-275 harness.drain' },
  },
} as const satisfies AcpV2Profile;

export const piAcpV2Profile = {
  spec: 'acp-v2.0.0-beta.7',
  runtimeInterface: 'native',
  features: {
    'session/new': {
      level: 'native',
      via: 'pi.ts:954-989 deferred open with a pending handle, createAgentSession at host.ts:855',
    },
    'session/resume': {
      level: 'native',
      via: 'pi.ts:1663-1667 retained ID and directory checks, SessionManager.open at host.ts:863-873',
    },
    'session/close': {
      level: 'native',
      via: 'pi.ts:1056-1078 host close acknowledgement, proved stop and drained pipes',
    },
    'session/prompt': {
      level: 'native',
      via: 'pi.ts:746-767 host turn request, SDK prompt at host.ts:421',
    },
    // host.ts:359-382 records the active turnId. The SDK prompt at host.ts:421-426 carries no key.
    'session/prompt.idempotencyKey': { level: 'absent' },
    'session/prompt.messageId': {
      level: 'lossy',
      via: 'pi.ts:757-767 host started reply',
      loss: 'The reply precedes SDK prompting and has no message ID (host.ts:382-421).',
    },
    'session/cancel': {
      level: 'native',
      via: 'host.ts:614-626 cancel setup or abort and clear the queue',
    },
    'state_update.state': {
      level: 'lossy',
      via: 'host.ts:381-390 active before preparation and host.ts:497 open or failed after settlement',
      loss: 'Host activity includes setup and does not distinguish a foreground wait for input.',
    },
    'state_update.stopReason': {
      level: 'native',
      via: 'outcome.ts:94-133 interrupt or final assistant reason at agent_settled (host.ts:415)',
    },
    // pi-runtime-capture.ts:74 rules out child IDs only.
    'state_update.background': {
      level: 'unknown',
      probe:
        'Hold a detached tool through agent_settled and check capture for a complete active list.',
    },
    agent_message: {
      level: 'lossy',
      via: 'pi-runtime-capture.ts:111-143 message_end assistant text',
      loss: 'Capture joins text parts and omits intermediate edits.',
    },
    // pi-runtime-capture.ts:121-134 selects only text parts (pi-runtime-capture.test.ts:124).
    agent_thought: { level: 'absent' },
    tool_call_update: {
      level: 'lossy',
      via: 'pi-runtime-capture.ts:144-172 tool_execution_start and tool_execution_end by toolCallId',
      loss: 'Intermediate tool progress is omitted.',
    },
    terminal_update: {
      level: 'unknown',
      probe:
        'Inspect a captured shell call for a terminal ID and output independent of the tool result.',
    },
    plan_update: {
      level: 'unknown',
      probe:
        'Inspect a captured planning Extension result for ordered entries and per-entry status.',
    },
    // pi-runtime-capture.ts:111-144 selects assistant text and stop phase without usage fields.
    usage_update: { level: 'absent' },
    compaction_update: {
      level: 'lossy',
      via: 'host.ts:467-473 new compaction entry IDs retained at pi.ts:1432',
      loss: 'Settlement reports IDs without progress or summary text.',
    },
    'session/request_permission': {
      level: 'lossy',
      via: 'host.ts:1023-1028 headless Extension confirm',
      loss: 'Confirmation always returns true without presenting permission options.',
    },
    'elicitation/create': {
      level: 'lossy',
      via: 'host.ts:1023-1028 ui_unsupported for Extension dialogs',
      loss: 'Selection and free input return undefined.',
    },
    // host.ts:1153-1158 registers managed URLs only. Local mcp.json has its own loader (host.ts:785).
    'session.mcp.stdio': { level: 'absent' },
    'session.mcp.http': {
      level: 'native',
      via: 'host.ts:1154-1158 registerMcpServer URL and headers',
    },
    'session/set_config_option': {
      level: 'native',
      via: 'pi.ts:947 configure model and host.ts:392 setThinkingLevel before prompt',
    },
  },
  beyondAcp: {
    'turn-bound-terminal': {
      level: 'native',
      via: 'host.ts:412-415 agent_settled and pi.ts:1350-1356 turn_settled matched to active turnId',
    },
    'completion-distinguished': {
      level: 'native',
      via: 'outcome.ts:94-133 self-abort, error and failed correlation cannot produce completion',
    },
    'exact-turn-steer': {
      level: 'native',
      via: 'host.ts:523-565 matches turnId and rechecks the same active work after session.steer',
    },
    'exact-turn-interrupt': {
      level: 'native',
      via: 'host.ts:590-599 checks turnId and awaits turn.done, pi.ts:1195-1223 verifies stop',
    },
    drain: { level: 'native', via: '../harness.ts:270-275 harness.drain' },
  },
} as const satisfies AcpV2Profile;

/** dsh uses ACP v1 and stays unregistered (../adapter-registry.ts:310-319). */
export const deepseekAcpV2Profile = {
  spec: 'acp-v2.0.0-beta.7',
  runtimeInterface: 'acp',
  features: {
    'session/new': { level: 'native', via: 'deepseek.ts:789-803 session/new and stored sessionId' },
    'session/resume': {
      level: 'native',
      via: 'deepseek.ts:531-545 session/resume with empty MCP set, Turn supply at deepseek.ts:825-832',
    },
    'session/close': {
      level: 'native',
      via: 'deepseek.ts:1164-1166 session/close reply and deepseek.ts:438-466 host stop and drain',
    },
    'session/prompt': {
      level: 'lossy',
      via: 'deepseek.ts:558 accepts the v1 session/prompt write at deepseek.ts:698-718',
      loss: 'The RPC replies at termination without an insertion receipt.',
    },
    // deepseek.ts:698-701 sends only prompt and sessionId.
    'session/prompt.idempotencyKey': { level: 'absent' },
    // deepseek.ts:708-710 reads stopReason. The ID at deepseek.ts:1633 identifies the RPC.
    'session/prompt.messageId': { level: 'absent' },
    'session/cancel': { level: 'native', via: 'deepseek.ts:1215 session/cancel by sessionId' },
    // deepseek.ts:1801-1824 filters out foreground state updates. A pending RPC proves no state.
    'state_update.state': { level: 'absent' },
    'state_update.stopReason': {
      level: 'lossy',
      via: 'deepseek.ts:708-710 v1 prompt response, checked at deepseek.ts:1753-1763',
      loss: 'end_turn merges completion and hook abort (acp-v2.ts:124-125).',
    },
    // deepseek.ts:1131-1136 marks child coverage unsupported and deepseek.ts:1824 drops state updates.
    'state_update.background': { level: 'absent' },
    agent_message: {
      level: 'lossy',
      via: 'deepseek.ts:1290-1314 agent_message_chunk text',
      loss: 'All chunks share one Turn-derived message reference (deepseek.ts:1047-1049).',
    },
    // deepseek.ts:1824 drops thought chunks from the semantic path.
    agent_thought: { level: 'absent' },
    tool_call_update: {
      level: 'lossy',
      via: 'deepseek.ts:1805-1821 tool_call and tool_call_update by toolCallId',
      loss: 'Capture drops titles and non-text content blocks (deepseek.ts:1836-1877).',
    },
    // deepseek.ts:1864-1878 selects text tool content and skips terminal references.
    terminal_update: { level: 'absent' },
    // deepseek.ts:1824 discards plan updates after the compaction and tool branches.
    plan_update: { level: 'absent' },
    // deepseek.ts:1824 also discards usage updates.
    usage_update: { level: 'absent' },
    // deepseek.ts:1801 recognizes compaction, but the pinned sender emits no compaction update.
    // See @deepseek-ai/dsh-acp@0.2.1-rc.5/lib/index.js:562-636,774-781,885-914.
    compaction_update: { level: 'absent' },
    'session/request_permission': {
      level: 'native',
      via: 'deepseek.ts:1510-1512 requestPermission with automatic choice at deepseek.ts:169-178',
    },
    // deepseek.ts:1509-1514 registers only the permission request handler.
    'elicitation/create': { level: 'absent' },
    // deepseek.ts:2376-2385 supplies HTTP only. See deepseek-native.test.ts:255 for local stdio.
    'session.mcp.stdio': { level: 'absent' },
    'session.mcp.http': {
      level: 'native',
      via: 'deepseek.ts:2380-2384 HTTP server URL and headers',
    },
    'session/set_config_option': {
      level: 'native',
      via: 'deepseek.ts:660-669 verifies reasoning_effort and deepseek.ts:1344-1355 verifies model',
    },
  },
  beyondAcp: {
    'turn-bound-terminal': {
      level: 'native',
      via: 'deepseek.ts:1633 and deepseek.ts:1735-1763 correlate the v1 reply by prompt RPC ID',
    },
    'completion-distinguished': {
      level: 'lossy',
      via: 'deepseek.ts:250-264 classifies end_turn as completed',
      loss: 'A hook abort can report success (acp-v2.ts:124-125).',
    },
    // deepseek.ts:716-719 exposes only interrupt and settled.
    'exact-turn-steer': { level: 'absent' },
    'exact-turn-interrupt': {
      level: 'lossy',
      via: 'deepseek.ts:1204-1235 checks the active Turn then waits for settlement or host stop',
      loss: 'The v1 cancel carries only sessionId. The peer cannot check the target Turn ID.',
    },
    drain: { level: 'native', via: '../harness.ts:270-275 harness.drain' },
  },
} as const satisfies AcpV2Profile;
