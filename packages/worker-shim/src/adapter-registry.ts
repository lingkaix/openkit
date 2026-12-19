import type { ReasoningEffort } from '@openkit/protocol';
import type { ReleaseAdapterKind, WorkerLineage } from '@openkit/worker-protocol';
import { codexResidentAdapter } from './adapters/codex.js';
import { createInputConsumptionObserver } from './adapters/input-consumption.js';
import { opencodeAdapter } from './adapters/opencode.js';
import { OPENCODE_REQUEST_KIND } from './adapters/opencode-plugin.js';
import { piResidentAdapter } from './adapters/pi.js';
import type { LifecycleDeadline } from './lifecycle-deadline.js';
import type { NativeOpenControl } from './native-open-control.js';
import type { RuntimeCaptureInput } from './runtime-capture.js';
import type { TurnLifecycleRecorder } from './turn-timeline.js';

/** One Shim-selected worker LLM route passed unchanged to an adapter. */
export interface WorkerAdapterLlmRoute {
  /** Credential visibility selected by NanoCore. */
  readonly credentialVisibility: 'none' | 'placeholder' | 'environment' | 'runtime-token';
  /** Worker-visible route endpoint. */
  readonly endpoint: {
    /** Endpoint compatibility family. */
    readonly kind: 'openai-compatible' | 'provider-compatible' | 'backend-local';
    /** Optional exact worker-visible base URL. */
    readonly workerBaseUrl?: string | undefined;
    /** Optional resolved upstream authority. */
    readonly upstream?:
      | {
          /** Upstream authority kind. */
          readonly kind: 'nanocore-gateway' | 'backend-local' | 'direct-provider';
          /** Optional non-secret upstream reference. */
          readonly baseUrlRef?: string | undefined;
        }
      | undefined;
  };
  /** Package-local route id. */
  readonly id: string;
  /** Exact resolved model id. */
  readonly model: string;
  /** Effective native model parameters projected by NanoCore, absent on older packages. */
  readonly modelParameters?:
    | {
        readonly contextWindow: number;
        readonly maxOutputTokens: number;
        readonly inputModalities: readonly ('text' | 'image' | 'audio' | 'video' | 'pdf')[];
        readonly reasoning: boolean;
      }
    | undefined;
  /** Present (including empty) only for a reasoning route; advertisement does not constrain delivery. */
  readonly reasoningEffortLevels?: readonly ReasoningEffort[] | undefined;
  /** NanoCore provider instance evidence id. */
  readonly providerInstanceId: string;
}

/** Fixed bounded native provenance declaration supplied by the AEP. */
export interface WorkerAdapterRuntimeProvenance {
  /** Canonical lineage attached to native evidence. */
  readonly lineage: WorkerLineage;
  /** Maximum native streams retained by the capture. */
  readonly maxStreamCount: number;
  /** Maximum aggregate native bytes retained by the capture. */
  readonly maxTotalBytes: number;
  /** Native-origin index path derived from the exact admitted Thread, adapter, and Turn. */
  readonly nativeOriginIndexPath: string;
  /** Raw-stream root derived from the exact admitted Thread, adapter, and Turn. */
  readonly rawStreamsRoot: string;
  /** Raw-stream manifest path derived from the exact admitted Thread, adapter, and Turn. */
  readonly streamManifestPath: string;
}

/** Process and pipe observations reported independently of the Turn outcome. */
export interface WorkerNativeEvidence {
  /** The addressed host exited; says nothing about inherited pipe writers or native flush. */
  readonly processExited?: boolean;
  /** The owned native output streams reached their complete drain boundary. */
  readonly pipesDrained?: boolean;
}

/** Product-safe normalized result returned by an adapter. */
export interface WorkerAdapterResult {
  /** Final assistant candidate, or null when none is trustworthy. */
  readonly assistantText: string | null;
  /** Optional bounded diagnostics for native delivery and settlement. */
  readonly diagnostics?: Readonly<Record<string, string>> | undefined;
  /** Independent native proofs preserved through shared Turn closeout. */
  readonly nativeEvidence?: WorkerNativeEvidence;
  /** For native interruption, immutable proof that this Turn's OpenKit request preceded adapter terminal correlation. */
  readonly interruptRequested?: boolean;
  /** Normalized terminal status; length preserves proved output or context exhaustion. */
  readonly status: 'completed' | 'length' | 'failed' | 'interrupted';
  /** Product-safe terminal reason. */
  readonly stopReason: string;
}

/**
 * The adapter's restricted native handle. `ready` carries the exact reference bytes the
 * Harness stores under the launch ID; their SHA-256 is the `nativeHandleDigest`.
 */
export type WorkerNativeHandle =
  | { readonly state: 'pending' }
  | { readonly state: 'ready'; readonly reference: Uint8Array }
  | { readonly state: 'unknown' };

/** Fixed loopback endpoints and the two session loopback credentials a resident runtime uses. */
export interface WorkerResidentLoopback {
  /** Capability base URL; the MCP endpoint of server `id` is `${capabilityBaseUrl}/mcp/${id}`. */
  readonly capabilityBaseUrl: string;
  /** Bearer for every capability request of this AgentSession. */
  readonly capabilityCredential: string;
  /** OpenAI-compatible inference base URL. */
  readonly inferenceBaseUrl: string;
  /** Bearer for every inference request of this AgentSession. */
  readonly inferenceCredential: string;
}

/** Exact private delivery identity; only the Core owner supplies its current generation. */
export interface WorkerHostManagedLoginReceipt {
  /** Existing canonical delivery receipt identity, bounded to 512 characters. */
  readonly receiptId: string;
  /** Current material generation, a positive safe integer. */
  readonly materialGeneration: number;
}

/** Access-only native delivery. Refresh material never crosses this private boundary. */
export interface WorkerHostManagedLoginAccess extends WorkerHostManagedLoginReceipt {
  /** Nonempty access token, at most 65536 UTF-8 bytes and without NUL. */
  readonly accessToken: string;
  /** Exact verified account equality key, at most 256 characters and without NUL/CR/LF. */
  readonly accountId: string;
  /** Stock provider plan, bounded to 64 characters, or unknown. */
  readonly planType: string | null;
}

/** Bounded native facts only; the trusted owner supplies binding identity and observation time. */
export interface WorkerHostManagedLoginObservation {
  /** Account-validated ordinary usage evidence, never a permission or availability inference. */
  readonly state: 'unknown' | 'available' | 'exhausted';
  /** At most two distinct native account windows. Reset clocks never prove recovery. */
  readonly windows: readonly {
    /** Exact account window identity. */
    readonly kind: 'primary' | 'secondary';
    /** Native nonnegative int32 percentage. */
    readonly usedPercent: number;
    /** Positive native window minutes bounded to 525600, or unknown. */
    readonly durationMinutes: number | null;
    /** Canonical UTC reset hint, or unknown. */
    readonly resetsAt: string | null;
  }[];
  /** Notifications trigger a bounded read; they are not observation authority. */
  readonly source: 'native-read';
}

/** Trusted Harness closure for an explicitly admitted Codex harness-Login binding. */
export interface WorkerHostManagedLogin {
  /** Requests fresh current access only after an actual Turn has bound its control authority. */
  readonly acquire: (
    reason: 'activate' | 'refresh',
    signal?: AbortSignal
  ) => Promise<WorkerHostManagedLoginAccess>;
  /** Acknowledges actual native activation or refresh-pipe delivery, not preparation. */
  readonly complete: (
    receipt: WorkerHostManagedLoginReceipt,
    signal?: AbortSignal
  ) => Promise<void>;
  /** Reports bounded native facts; it cannot select a reference, grant, account or clock. */
  readonly observe: (
    value: WorkerHostManagedLoginReceipt & {
      readonly observation: WorkerHostManagedLoginObservation;
    }
  ) => Promise<void>;
}

/** Input to open one resident native binding for one AgentSession. */
export interface WorkerResidentOpenInput {
  /** Exact Core launch ID. */
  readonly launchId: string;
  /** Disposable AgentSession-private control root below `/openkit`. */
  readonly controlRoot: string;
  /**
   * Safe environment of the resident host: the image allowlist, the fixed scratch root, and the
   * session-static runtime environment. It never contains an upstream route token.
   */
  readonly environment: Readonly<Record<string, string>>;
  /** Loopback endpoints and session credentials. */
  readonly loopback: WorkerResidentLoopback;
  /** One open interruption owner supplied by the Worker Shim receipt; direct embeddings may omit it for the default local open allowance. */
  readonly openControl?: NativeOpenControl;
  /** Private native callback; only explicit harness or codex-login admission installs it. */
  readonly hostManagedLogin?: WorkerHostManagedLogin;
  /**
   * Predecessor reference bytes whose SHA-256 the Harness already matched against the carried
   * digest, or null for a new conversation. The adapter validates the native result before work.
   */
  readonly resumeReference: Uint8Array | null;
  /** Retained native data root of the Thread inside the Sandbox volume. */
  readonly stateRoot: string;
}

/** Per-Turn input for one resident binding, resolved from the Turn's own AEP. */
export interface WorkerResidentTurnInput {
  /** Called once, only when this call's original input receives a verified native intake ACK. */
  readonly onInputAccepted?: (() => void) | undefined;
  /** Cancels queued cold startup; admitted native work keeps its existing interrupt owner. */
  readonly signal?: AbortSignal;
  /** Shared value-free recorder for native events and host exit evidence unavailable to the Harness. */
  readonly recordLifecycleFact?: TurnLifecycleRecorder;
  /** The package's unique preferred LLM route selected by the Harness. */
  readonly llmRoute: WorkerAdapterLlmRoute;
  /** Exact admitted logical-model routes fixed for this binding; the adapter must use the preferred llmRoute for this Turn and may select only a route in this set for later Turns. */
  readonly allowedLlmRoutes: readonly WorkerAdapterLlmRoute[];
  /** Recorded preference from this Turn's AEP; absence leaves native selection in place. */
  readonly reasoningEffort?: ReasoningEffort | undefined;
  /** Catalog-selected MCP server ids exposed through the fixed capability route. */
  readonly mcpServerIds: readonly string[];
  /** Admission-bound live observation capture. */
  readonly runtimeCapture: RuntimeCaptureInput;
  /** Optional separately owned native provenance declaration. */
  readonly runtimeProvenance?: WorkerAdapterRuntimeProvenance | undefined;
  /** Worker-local Skill trees imported for this Turn. */
  readonly skillTargetPaths: readonly { readonly id: string; readonly targetPath: string }[];
  /** Turn-private directory for native-only outputs, removed after collection. */
  readonly turnDirectory: string;
  /** Exact Core Turn identity. */
  readonly turnId: string;
  /** Private worker Turn input. */
  readonly turnInput: string;
  /** Worker-visible native working directory. */
  readonly workingDirectory: string;
}

/** Bounded user text correlated with the product Item; native identifiers stay private. */
export interface WorkerResidentSteerInput {
  readonly inputItemId: string;
  readonly inputDigest: string;
  readonly input: string;
}

/** Native admission only; a possible write with no exact response remains unknown. */
export type WorkerResidentSteerResult =
  | { readonly disposition: 'accepted'; readonly inputItemId: string; readonly inputDigest: string }
  | { readonly disposition: 'refused'; readonly reasonCode: 'stale' | 'unsupported' | 'busy' }
  | { readonly disposition: 'unknown'; readonly reasonCode: 'outcome_unknown' };

/** One accepted native Turn, or an unproved native attempt retained for Harness cleanup. */
export interface WorkerResidentTurn {
  /** Qualified exact-work native admission; absence means unsupported and permits no native contact. */
  steer?(
    input: WorkerResidentSteerInput,
    deadline?: LifecycleDeadline
  ): Promise<WorkerResidentSteerResult>;
  /** Resolves with the native terminal result or failure after confirmed host stop; rejects if the stop remains unknown. */
  readonly settled: Promise<WorkerAdapterResult>;
  /** Requests interruption and resolves only after the addressed native work is proved stopped; rejection or non-resolution does not prove settlement. */
  interrupt(deadline?: LifecycleDeadline): Promise<void>;
}

/** One resident native binding that outlives its Turns. */
export interface WorkerResidentSession {
  /** Settles when the resident host ends on its own; a close does not settle it as a failure. */
  readonly exited: Promise<void>;
  /** Liveness of the resident host process. */
  childState(): 'absent' | 'running' | 'stopping' | 'unknown';
  /**
   * Revokes the native binding and ends a dedicated host; retained native data stays.
   * Failed-open cleanup passes the original open deadline; an omitted deadline starts the
   * ordinary close allowance for an established binding.
   */
  close(deadline?: LifecycleDeadline): Promise<void>;
  /** Proves the current restricted native handle without starting work. */
  nativeHandle(): Promise<WorkerNativeHandle>;
  /** Reports current native proofs without starting work; omission supplies no implicit proof. */
  nativeEvidence?(): WorkerNativeEvidence;
  /** Returns accepted native work or an unproved attempt for Harness cleanup; rejects only when the runtime did not accept the Turn and no native Turn work remains live. */
  startTurn(input: WorkerResidentTurnInput): Promise<WorkerResidentTurn>;
}

/** Adapter-owned, pinned projection into Core's existing WorkerInferenceRuntimeHint contract. */
export interface WorkerInferenceRuntimeHintMapping {
  /** Native headers consumed by this mapping and removed before the Core hop. */
  readonly headers: readonly string[];
  /** Native body fields consumed by this mapping and removed before the Core hop. */
  readonly bodyFields: readonly string[];
  /**
   * Validates native projections and returns an ephemeral normalized hint without authority.
   *
   * @param headers Native inference request headers, before upstream credential substitution.
   * @param request Decoded native inference body.
   * @returns Core-contract hint, or undefined when native metadata is absent.
   */
  map(
    headers: Headers,
    request: Record<string, unknown>
  ): Readonly<Record<string, unknown>> | undefined;
}

/** The adapter's qualified Worker stop scope. */
export type WorkerStopDeclaration =
  | { readonly kind: 'best-effort' }
  | { readonly kind: 'exact'; readonly proofKind: string };

/** Worker-side adapter for one resident native runtime. */
export interface WorkerResidentAdapter {
  /** Verifies the original submission against the active native inference request. */
  readonly createInputConsumptionObserver?: typeof createInputConsumptionObserver;
  /** Native request classifier consumed locally before forwarding inference. */
  readonly inferenceRequestKindHeader?: string;
  /** Qualified stop scope. Legacy Harness injections may omit the declaration. */
  readonly stop?: WorkerStopDeclaration;
  /** Pinned native inference mapping, bound once at session registration. */
  readonly inferenceRuntimeHintMapping?: WorkerInferenceRuntimeHintMapping;
  /**
   * Opens one resident binding, new or by resume. Rejection guarantees that no native binding or
   * effect remains live; otherwise cleanup ownership must remain with the Harness and admission
   * stays fenced.
   *
   * @param input launch ID, roots, loopback, environment, and resume reference.
   * @returns The live binding.
   */
  openSession(input: WorkerResidentOpenInput): Promise<WorkerResidentSession>;
}

/**
 * Static production adapter registry bundled into every governed worker image. The per-Turn
 * Codex, OpenCode, and Pi adapters were removed with bounded-turn and per-Turn launch. The
 * resident Codex App Server v2, OpenCode, and Pi adapters are registered here.
 * DeepSeek 0.2.1-rc.5 stays unregistered: its `end_turn` folds completed, aborted and unknown
 * outcomes (#773). The Harness refuses new and resumed bindings before native work until
 * released, correlated terminal evidence meets the DeepSeek adapter specification.
 */
export const WORKER_ADAPTERS: Readonly<
  Record<string, WorkerResidentAdapter & { readonly stop: WorkerStopDeclaration }>
> = {
  codex: { ...codexResidentAdapter, createInputConsumptionObserver, stop: { kind: 'best-effort' } },
  opencode: {
    ...opencodeAdapter,
    createInputConsumptionObserver,
    inferenceRequestKindHeader: OPENCODE_REQUEST_KIND,
    stop: { kind: 'best-effort' },
  },
  pi: { ...piResidentAdapter, createInputConsumptionObserver, stop: { kind: 'best-effort' } },
} satisfies Record<
  ReleaseAdapterKind,
  WorkerResidentAdapter & { readonly stop: WorkerStopDeclaration }
>;
