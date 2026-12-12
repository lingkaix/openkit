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
 *   an ACP bridge in front of them: each measured bridge lost an exact-Turn guarantee.
 * - No generic driver yet. {@link AcpV2Driver} is the shape of a future generic ACP v2 client.
 *   Build it only when a second ACP runtime is actually integrated. Then extract it from the
 *   existing ACP adapter (`deepseek.ts`, ACP v1) using the same interactions and failure samples
 *   from both runtimes, and keep runtime differences in {@link AcpV2Quirks}, not in branches.
 * - ACP v2 is not the Worker contract. What the Harness needs and ACP v2 cannot express is
 *   listed in {@link WORKER_GUARANTEES_BEYOND_ACP_V2}. It stays in {@link WorkerResidentAdapter}
 *   and the worker-protocol package. Never carry it only in an ACP `_meta` field: `_meta` has no
 *   validation.
 *
 * References: the ACP v2 specification and `@agentclientprotocol/sdk/experimental/v2` (the
 * repository SDK predates beta.7; switch to its types when the dependency is upgraded), the
 * LodyAI per-runtime quirks table (v1-provider-quirks), and the native drivers of Paseo and
 * T3 Code (native-first precedent).
 */
import type { WorkerResidentAdapter } from '../adapter-registry.js';

/** ACP v2 features that decide what a Worker adapter can prove. Names are spec method,
 * notification, field or capability paths. */
export const ACP_V2_FEATURES = [
  'session/new',
  'session/resume',
  'session/close',
  'session/prompt',
  'session/prompt.idempotencyKey',
  'session/cancel',
  'state_update.idle.stopReason',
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
 * addresses the session foreground, not one Turn.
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

/** ACP v2 stop reasons (spec `StopReason`). There is no aborted value. */
export type AcpV2StopReason =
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
   * Classifies the end of one prompt. Return 'unknown' when this runtime cannot prove which end
   * occurred. Known examples: dsh maps both completion and hook aborts to end_turn, and
   * Antigravity `agy acp` can report a failed run as warning text plus end_turn.
   */
  terminal(input: {
    readonly stopReason: AcpV2StopReason | null;
    readonly notices: readonly string[];
  }): 'completed' | 'cancelled' | 'failed' | 'unknown';
  /** What the runtime does with session/prompt while a prompt runs. ACP v2 allows both. Only a
   * runtime that proves which Turn receives the input can back `WorkerResidentTurn.steer`. */
  readonly promptWhileBusy: 'insert' | 'queue' | 'unknown';
}

/**
 * Shape of the future generic driver: one ACP v2 client connection per resident binding (one
 * Thread, one ACP session). It is a {@link WorkerResidentAdapter}:
 * `openSession` = initialize + session/new or session/resume (no replay);
 * `startTurn` = session/prompt with the Core Turn id as idempotencyKey, settled by the idle
 * update through {@link AcpV2Quirks.terminal};
 * `interrupt` = session/cancel, settled only by the following idle update with stopReason
 * cancelled; `close` = session/close; `steer` exists only when the profile measures
 * exact-turn-steer as native.
 */
export interface AcpV2Driver extends WorkerResidentAdapter {
  readonly profile: AcpV2Profile;
  readonly quirks: AcpV2Quirks;
}
