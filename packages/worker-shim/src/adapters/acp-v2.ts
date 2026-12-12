/**
 * ACP v2 seam for Worker adapters. Interface only: nothing implements it yet.
 *
 * Read `docs/decisions/20261212-harness_protocols.md` before you change this file, add an
 * adapter, or put ACP between the Harness and a runtime.
 *
 * - Standard. The names below follow Agent Client Protocol v2, schema `v2.0.0-beta.7`
 *   (2026-12-11, Preview). ACP v2 is the yardstick for every Worker adapter: each adapter is
 *   measured feature by feature against it with an {@link AcpV2Profile}. A profile is evidence
 *   for Worker admission; it never admits a runtime by itself.
 * - Native first. An adapter talks ACP to its runtime only when ACP is that runtime's official
 *   primary interface (Core communication: "ACP is used only where a runtime's native interface
 *   is ACP"). Codex app-server, OpenCode server and Pi keep their native interfaces. Do not add
 *   an ACP bridge in front of them: each measured bridge lost exact Turn addressing or the
 *   distinction between terminal causes (the Pi bridges merge two kinds of abort into cancelled).
 * - No generic driver yet. {@link AcpV2Driver} is the shape of a future generic ACP v2 client.
 *   Build it only when a second ACP runtime is actually integrated. First compare the behavior
 *   that the two runtimes actually share, then decide what to share. The existing ACP adapter
 *   (`deepseek.ts`) speaks ACP v1 and takes the terminal from the prompt response, so its
 *   settlement is not v2 settlement logic. Keep measured runtime differences in
 *   {@link AcpV2Quirks}, not in branches.
 * - ACP v2 is not the Worker contract. What the Harness needs and ACP v2 cannot express is
 *   listed in {@link WORKER_GUARANTEES_BEYOND_ACP_V2}. It stays in {@link WorkerResidentAdapter}
 *   and the worker-protocol package. Never carry it only in an ACP `_meta` field: `_meta` has no
 *   validation. Exact resume, retained close, input receipts and leases keep their own contracts.
 *
 * References: the ACP v2 specification (Prompt Lifecycle, Session Setup, Extensibility) and
 * `@agentclientprotocol/sdk/experimental/v2` (the repository SDK predates beta.7; switch to its
 * types when the dependency is upgraded), the LodyAI per-runtime quirks table
 * (v1-provider-quirks), and the native drivers of Paseo and T3 Code (native-first precedent).
 */
import type { WorkerAdapterResult, WorkerResidentAdapter } from '../adapter-registry.js';

/**
 * ACP v2 features that decide what a Worker adapter can prove. Names are spec method,
 * notification, field or capability paths; an update name also covers its chunk form. Not every
 * feature is an admission condition: admission keeps its own conditions.
 */
export const ACP_V2_FEATURES = [
  'session/new',
  'session/resume',
  'session/close',
  'session/prompt',
  'session/prompt.idempotencyKey',
  /** `PromptResponse.messageId`, correlated with the `user_message` update of that input. */
  'session/prompt.messageId',
  'session/cancel',
  /** `state_update.state`: running, requires_action, idle or unknown (visibility lost). */
  'state_update.state',
  /** `state_update.stopReason`, a sibling of `state` on an idle update. */
  'state_update.stopReason',
  /** `state_update.background`: a snapshot of independent work; any state can carry it, and
   * an omitted or null list is unreported, not empty. */
  'state_update.background',
  'agent_message',
  'agent_thought',
  'tool_call_update',
  'terminal_update',
  'plan_update',
  'usage_update',
  'compaction_update',
  'session/request_permission',
  'elicitation/create',
  'session.mcp.stdio',
  'session.mcp.http',
  'session/set_config_option',
] as const;
export type AcpV2Feature = (typeof ACP_V2_FEATURES)[number];

/**
 * Worker guarantees that ACP v2 cannot express. The ACP v2 idle update carries no Turn id and
 * an optional stopReason, ACP v2 has no steer method and no aborted result, and its cancel
 * addresses the session foreground, not one Turn. ACP can name several stop reasons; it cannot
 * make a runtime report them faithfully. `drain` belongs to the Harness instance.
 */
export const WORKER_GUARANTEES_BEYOND_ACP_V2 = [
  'turn-bound-terminal',
  'completion-distinguished',
  'exact-turn-steer',
  'exact-turn-interrupt',
  'drain',
] as const;
export type WorkerGuaranteeBeyondAcpV2 = (typeof WORKER_GUARANTEES_BEYOND_ACP_V2)[number];

/** One measurement. `via` names the runtime interface or event that gives the result. */
export type AcpV2Measure =
  | { readonly level: 'native'; readonly via: string }
  | { readonly level: 'lossy'; readonly via: string; readonly loss: string }
  | { readonly level: 'absent' }
  | { readonly level: 'unknown'; readonly probe: string };

/** One adapter measured against ACP v2. */
export interface AcpV2Profile {
  readonly spec: 'acp-v2.0.0-beta.7';
  /** The runtime's own interface that the adapter uses. */
  readonly runtimeInterface: 'native' | 'acp';
  readonly features: Readonly<Record<AcpV2Feature, AcpV2Measure>>;
  readonly beyondAcp: Readonly<Record<WorkerGuaranteeBeyondAcpV2, AcpV2Measure>>;
}

/**
 * The stop reasons that ACP v2 names (spec `StopReason`). There is no aborted value. On the wire
 * the reason can also be absent, null, custom or a future string, so a driver reads it as
 * `string | null` (absent = null) and uses this list only to recognize known values.
 */
export type AcpV2KnownStopReason =
  | 'end_turn'
  | 'cancelled'
  | 'error'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal';

/** Runtime differences that a generic ACP v2 driver applies. Add a member only for a measured
 * difference of a real runtime. */
export interface AcpV2Quirks {
  /**
   * Maps the stop reason of an idle update to a Worker status. The driver calls it only after it
   * has proved that this idle update ends the target Turn's work. Standard mapping: end_turn ->
   * completed, max_tokens -> length (only when the runtime proves output or context
   * exhaustion), error and refusal -> failed, cancelled -> interrupted only when this Turn's
   * interrupt request preceded the terminal. max_turn_requests is not length. Return 'unknown'
   * for an unrecognized, absent or unprovable reason: the foreground stopped, the cause is
   * unknown, and it is never presumed success. Measured deviation: dsh reports completion and
   * hook aborts both as end_turn, so its end_turn is 'unknown'.
   */
  terminal(stopReason: string | null): WorkerAdapterResult['status'] | 'unknown';
  /** What the runtime does with session/prompt while a prompt runs. ACP v2 allows both. 'insert'
   * alone does not prove exact steer: only a runtime that proves which Turn receives the input
   * can back `WorkerResidentTurn.steer`. */
  readonly promptWhileBusy: 'insert' | 'queue' | 'unknown';
}

/**
 * Shape of the future generic driver: one ACP v2 client connection per resident binding (one
 * Thread, one ACP session). It is a {@link WorkerResidentAdapter}. A path that cannot be proved
 * before its native effect is refused before the effect (Worker admission D3).
 *
 * - `openSession` establishes the binding: initialize, then check the negotiated version and
 *   `capabilities.session`. `session/new` needs the working directory and the client MCP set,
 *   which arrive with the Turn input, so a new binding may return a pending handle and create
 *   the native session at the first `startTurn`. A resume proves the original handle at open
 *   with `session/resume` (the full MCP set for this resume, which can be empty; never the
 *   authorization of an earlier Turn) and never falls back to pending or a new session.
 *   No replay; the current state snapshot still applies. A later Turn whose working directory or
 *   MCP set differs from the session's is refused before any native effect.
 * - `startTurn` sends `session/prompt` with the Core Turn id as idempotencyKey. It calls
 *   `onInputAccepted` only on a verified intake receipt for this input (`messageId` correlated
 *   with its `user_message`); an insert acknowledgement does not prove consumption. An idle
 *   update settles the Turn only when the driver proves that it ends this Turn's work: idle can
 *   repeat and carry an older reason, the agent can start foreground work itself, and a prompt
 *   inserted while another is cancelled can start after that cancel's idle. Then
 *   {@link AcpV2Quirks.terminal} classifies it. If attribution is lost after the write, keep the
 *   attempt for Harness cleanup: never report it as not accepted and never resend it on the
 *   idempotencyKey alone.
 * - `interrupt` first checks that the target is still the current foreground work, because
 *   `session/cancel` cancels the foreground that is current when the cancel arrives and the
 *   prompts received before it that are not yet inserted; a stale cancel can hit a successor. A
 *   prompt received after the cancel can still run, so its later start proves nothing about the
 *   target. `interrupt` resolves only when the target is proved stopped: a proved natural end,
 *   an idle cancelled whose reported `background` holds none of the target's work (an omitted
 *   or null list is not that proof), or a proved host stop. A `state` of unknown proves neither
 *   stop nor running. Otherwise the cleanup duty stays. The driver attributes a cancelled
 *   reason with the frozen `interruptRequested`: it freezes when the terminal is correlated,
 *   and a later request never rewrites the result. Existing example: `deepseek.ts` interrupt
 *   and `turn.ts` terminal correlation.
 * - `close` revokes the binding, sends `session/close` for an established ACP session, ends the
 *   dedicated host and keeps the retained native data. A successful `session/close` proves none
 *   of the other three; each is proved separately (`deepseek.ts` closes the session and the
 *   process separately). A pending binding can close before its first Turn: when the driver has
 *   proved that no session was created, it skips `session/close` and still revokes the binding
 *   and ends a started host. A missing session id alone does not prove that no session exists.
 * - `steer` exists only when the profile measures exact-turn-steer as native; each delivery
 *   result is checked, and without support there is no native contact.
 */
export interface AcpV2Driver extends WorkerResidentAdapter {
  readonly profile: AcpV2Profile;
  readonly quirks: AcpV2Quirks;
}
