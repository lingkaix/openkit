# Internal Core Roles

This directory owns the deterministic Workflow Coordinator, Internal Role Execution Profile resolution, the bounded shared Internal Agent Loop, structured worker delegation payloads, and shared redaction helpers used by NanoCore services.

## Boundaries

- Keep Coordinator decisions request-scoped and deterministic; mode services own persistence and effects. Mode entries supply required trusted `entryIntent: explicit_task`, which selects eligible worker supply and composes the exact instruction without semantic reclassification. Direct `task.start` derives it from the operation; confirmed Assistant handoff derives it from the existing Pending Request's exact human selection. Ordinary conversation reaches the Assistant model and fixed Tools.
- Every internal `AgentTool` carries only its validating Zod `input` schema; `internal-agent-loop.ts`, `rolling-context.ts`, and `assistant-answer.ts` derive the wire JSON Schema through `providerToolDefinitions` and `../tool-input.ts`. The loop validates arguments once and hands the parsed value to `execute`, returning a bounded `invalid_tool_input` refusal on failure without silent coercion or unknown-key echoing.


- `../goals/goal-task-tools.ts` has the Tools with which the Coordinator of a Goal gives work and reads what came back. It works for the responsible person: each call checks the current rights of that person and the active Goal delegation together, and its reads reach the Task Threads of this Goal only.
- Keep every NanoCore-owned model-using built-in Agent's fixed System Prompt in `builtin-prompts.ts`, including Assistant, Goal Coordinator, Policy Agent gate and context compaction callers. Its assembler checks non-empty fixed text and the 3000 Unicode-codepoint ceiling before dispatch; current private administration identifiers are appended from server-owned context at admission, while current Tool definitions and work messages stay with their entry owners. The Knowledge Manager prompt requests short syntheses with exact Source references and keeps originals in Sources.

- Resolve internal-role profile preference User first, then Workspace, then Server, and admit only logical models whose derived capabilities satisfy the profile. Production callers pass the Gateway's live subscription and API-key presence dependencies and loaded `modelPresets` for current route availability. Only an untouched shipped role default whose own preset tier (`routes: "preset"`) has zero computed routes while `model-presets.jsonc` is present falls back to available `core` when admitted and when no User, Workspace, or call-level override is present; when `model-presets.jsonc` is absent, or for any server-authored profile (including an edited built-in profile), authored route list (`routes: []`), missing capability, explicit override, or explicit request for an empty preset, the role stays refused. Each Provider invocation resolves that pinned logical ID again from the current runtime snapshot and live dependencies, then restarts logical dispatch from the first available member that satisfies the admitted capabilities and known coherent context/output minimums. Required capabilities and known coherent limits stay pinned; current known member limits below those minimums are skipped through the existing pinned-capability selection path. Physical input admission still requires a known usable context limit from effective member metadata. An unavailable route is skipped, and an ID that no longer resolves returns the existing unavailable outcome.

- `assistant-tools.ts` assembles the fixed Tools of the Personal Assistant as the accepted Tool set does (`workspace.dashboard`, `thread.history.read` via `history-tool.ts`, `knowledge.ask`, `workspace.create`, the two proposals via `handoff-tools.ts`, the Goal operations, Memory or `knowledge.tell`, `skill.read` via `skill-tool.ts`, then the Kernel/UI Tools) and returns the run-scoped history check and proposed handoff alongside the Tools.

- `handoff-tools.ts` offers `task.start` and `goal.create` as proposals. They start nothing: each run may propose one piece of work, which `../history/assistant-handoff-operations.ts` turns into a question to the person in the same write that ends the Turn. `../conversation/assistant-handoffs.ts` starts confirmed work and checks the person again.

- `history-tool.ts` owns `thread.history.read`. It finds earlier messages newest-first through `history.message.search` using the shared case-insensitive word and quoted-phrase matcher in `../search-text.ts` (bounded to 256 characters and 32 terms), or reads the Items of a range that a context summary names, admits the person again on each call, shows only Items that `history/source-lineage-read.ts` opens for the conversation that gets the answer (so a private Thread only in that person's private conversation, also to an administrator), and returns bounded pages with a cursor (setting `stoppedAtBound: true` when the readable scan bound was reached before `limit` was filled). It keeps the Items that it showed, and `conversation/assistant-reply.ts` asks for them again before each model call and before the answer is published. Beside an answer it names the pages behind it, and behind the answers before it, that were changed or withdrawn since, or says that the sources cannot be checked. It records all of these pages on the running Turn, so that a later run is told about them too. A result from externally influenced work marks the running Turn.

- `skill-tool.ts` owns `skill.read`. It reads only the Skills of `assistant.resources.skillIds` in the authored Workspace configuration, at the pinned version or else the current one, fixed at the first read of a run, through `catalog.read`, `catalog.skill-version-read` and `catalog.skill-content-read` as the person. It shows only regular UTF-8 files under relative paths without hidden segments, redacted and in bounded pages.

- Keep worker delegation schemas here because they are the concrete handoff from mode decisions to worker execution.

- Configured product and worker agents belong to `../agents/`; governed worker execution and recovery belong to `../runtime/`.

- Keep shared redaction helpers free of workflow or diagnostics ownership. Sanitize decoded JSON string values and property names while preserving valid structure and unchanged safe bytes; opaque text retains its existing credential filters.

## What a person or an operator can rely on

Core-answered conversation submissions (`assistant-turn.ts`) wait up to 50 seconds (`BOUNDED_TURN_WAIT_MS`, set below the MCP client SDK's 60-second `DEFAULT_REQUEST_TIMEOUT_MSEC` and common proxy limits) for a running Turn to finish before answering `202` with `outcome: 'accepted'` and the live running Turn. The Turn continues independently without the caller, and callers read its final result through `turn.read` or the Thread history reads.

Knowledge Manager defaults to a 300-second run and editor deadline, with existing explicitly authored profile limits unchanged. Its own deadline retains `knowledge_manager_timeout` on the failed Turn; caller cancellation remains separate. The timeout adds no retry or alternate Provider path.

Rolling context reports unavailable required source evidence as `internal_agent_context_source_unavailable`, separately from physical capacity. Internal diagnostics name only the fixed native check; Turn errors keep a safe summary. Empty retrieval traces keep current owner, audience, KB and identity admission and carry no selected-page byte dependency; their age grants no exception. Source failure stops the affected Provider dispatch. What became of the Knowledge behind earlier answers, and a record of it that is lost, is no failure: the model is told beside the message.

## Verification

Run `internal-agent-loop.test.ts` and `profile-resolver.test.ts`, and the focused entry or Coordinator tests affected by the change, followed by the package gates in the NanoCore source guide.

Run `../goals/goal-coordinator.test.ts` for the wake after a change, the proposal, the result, the restart and the cancellation of a Coordinator, and `../contract/a-goal-gives-work-to-a-worker.test.ts` for the work that it gives.
