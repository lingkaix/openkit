# LLM

This directory owns LLM Gateway behavior, provider dispatch, upstream clients and adapters, provider-subscription accounts, public OpenAI-compatible projection, and usage observation.

NanoCore pins pi-ai `0.99.2` and consumes the vendored models.dev `2026-10-01` snapshot. The adapter supplies `Context` to the stock `Models` entry points; provider callbacks receive normalized `TranscriptContext`, with prompts and tools carried by system messages. Conformance fixtures inspect those declarations through the stock transcript accessors. The pin-specific Responses patch emits raw argument deltas without parsing each prefix. `pi-ai-tool-arguments.test.ts` checks parse count, event order, final arguments and the partial result on provider failure. Run `node apps/nanocore/scripts/measure-streamed-tool-arguments.ts` from the repository root to measure the installed parser offline.

## Boundaries

- Keep Gateway routes, dispatch, direct public-format mapping and native admission, upstream error normalization, provider-subscription account state, and prompt-cache behavior here.

- Publish logical model IDs only. Private Provider profile and native model route members remain Gateway-owned. The pinned models.dev inventory supplies optional metadata, not model-ID admission. Provider-scoped `modelMetadata` overlays share one effective resolver between logical-model selection and adapter construction, with explicit false/zero precedence and no shared stock-model mutation. Mixed or unknown families permit multiple authored members; their shared family is null unless every member with known metadata names the same family. Discovery lists a logical model only when the shared planner selects an available member; with failover disabled, a backup alone does not make it discoverable. Configured IDs remain valid when supply disappears.

- `../providers/` is the single owner of configured provider instances, profiles, credential references, and readiness projection.

- `../capability/` owns durable capability-call and usage ledger operations; LLM code records observations through that owner.

- Consume resolved credentials without serializing secret-bearing configuration or creating a second provider vocabulary.

- Provider-native payloads remain private while public responses preserve the documented OpenAI-compatible contract and redaction rules.
- `provider-subscription-account-store.ts` holds what Core last read of each account record, and `provider-subscription-account-steps.ts` uses the files on the file worker. The held records only answer whether an account can serve now; each use of an account reads its record again. A change waits while a copy of the whole deployment is made, and a change that failed is read again before Core says anything about it.

- A credential of an account is stored, refreshed and removed through the Vault, where the commit of the Core reference decides (`../vault/README.md`). The account record follows it. When nobody knows whether a refreshed credential is stored, its Audit event says `unknown`.

- Every five minutes the Gateway uses a limit reset that expires soon. One pass runs at a time, and an account that fails does not stop the pass. The Gateway ends only after a running pass, for at most 1.5 seconds; a reset that is cut there keeps an unknown outcome in the Audit.

- `title-generation.ts` names the Threads that Core opens for Tasks and Goals when `titleLogicalModelId` is set. The caller does not wait for it, and it changes only the name that the Thread started with.

- `provider-subscription-operation-implementations.ts` exposes the deployment-admin App API for both supported provider families, and every production Gateway path dispatches through `PiAiGatewayClient`.

- Internal worker inference accepts only its distinct inference-family live token plus the narrow transport contract; the authenticated AEP owns logical-model admission, admitted context/output minimums, and durable lineage; current members below those known minimums are excluded before Provider attempts. Privileged request fields remain server-owned, and worker-control or sandbox-binding values cannot authenticate inference. After closed-vocabulary validation, Worker Responses retain their admitted top-level local tools; the Pi boundary selects native local-tool admission from the resolved upstream API and member capability. Cross-protocol mappings retain standard function definitions without wrapping or clearing them.


## What a caller can rely on

`gateway-execution.ts` retries settled `rate_limited` and `provider_unavailable` failures at most three times (1, 2 and 4 seconds), independently of failover. Settled authentication and quota failures advance only when failover is enabled; other closed kinds terminate. A valid Retry-After replaces a computed delay only when at most 10 seconds and strictly within the remaining deadline; longer waits are never shortened. One absolute 120-second pre-commit deadline bounds attempts and waits, with a 32 KiB lifecycle buffer. Live deadline or cap expiry commits without killing the Provider; known held failures fail privately. Lifecycle events and worker heartbeats become public only when text, reasoning, tool output or a validated terminal protocol result commits, or a live cap/deadline commits. A committed attempt never retries or advances, and the deadline never cuts its stream. Caller cancellation reaches active adapter work and retry waits. The pi-ai client classifies a terminal failure before publishing terminal usage or invoking terminal semantic observers. Its non-stream abort race keeps an already observed Provider failure if a callback aborts afterward; cancellation before that observation retains the caller’s exact reason. An aborted request never retries or advances in either ordering. Terminal error results fail before non-stream release; length/incomplete and readable refusal results retain their protocol meaning. Enabled failover exhaustion exposes the terminating attempt’s closed OpenKit kind as `error.cause` beside the fixed message, type and code. Selection without an available member omits `cause`; disabled failover and request-terminal failures retain their own classified errors without a public cause. Provider text and identity never enter the cause. Attributed consumers open one logical CapabilityCall before planning and retain private route lineage through the shared dispatcher; same-member retries and failover append to that call. Public caller request IDs already present in the ledger are refused before Provider access. Unattributed requests retain only request-local selection. The optional absolute transport deadline uses the executor wall clock and is passed to inference clients without imposing a stream timeout. Missing terminal stream evidence retains an unknown attempt result and the existing truncation diagnostic.

Confirmed native Codex compaction uses only the adapter-validated ephemeral `requestKind` in the existing Worker inference hint. A pre-output compaction dispatch failure returns HTTP503, `provider_error`, `context_compaction_unavailable`, and `Context compaction is unavailable.` An ordinary or indistinguishable request keeps its existing error; cancellation and post-output failure keep their transport categories. Native phase metadata is stripped before Provider dispatch and adds no durable field or compactor. Run the full `worker-inference-runtime-hint.test.ts` module with one worker.

Worker inference refuses a syntactically valid model outside its authenticated AEP with `worker_logical_model_not_allowed` before Provider or capability effects. It uses the same refusal when a primary request names a logical model other than the Turn selection in that AEP. Validated prewarm, compaction, and runtime-native child evidence keep their own selection within the allowed set. Caller-supplied scope, Provider, state and other lineage authority retain `worker_inference_lineage_mismatch`; request-shape validation remains separate.

## Verification

Run the focused Gateway, dispatcher, upstream client, provider-subscription, usage, mapping, and prompt-cache tests affected by the change, followed by the package gates in the [NanoCore source guide](../README.md).
