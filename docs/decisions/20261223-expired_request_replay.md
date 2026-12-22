---
status: Accepted
id: expired_request_replay
date: "2026-12-23"
level: L2
decider: engineer by delegation to the SUPERVISOR and independent consultant
ruling: "CR-REQUEST-REPLAY-1222, round 2, engineer ruling on the expired-request rule subject to agreement"
discussion: "CR-REQUEST-REPLAY-1222, round 2, expired-request agreement"
supersedes: none
---

# Answer late requests from the effect owner

## Question

Which facts can still decide a client retry after its ordinary receipt expires?

## Options

- Refuse every retained effect. This sends a caller to recovery even when the owner can prove the original result.
- Start again on every miss. A delayed rename can overwrite a later edit, and a lost acknowledgement can cause a second launch.
- Use the owner's independent proof and allow fresh admission where ordinary command checks make it safe. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15. The deciding properties are truthful outcomes, safe retries and one owner for the decision.

## Choice

The protocol distinguishes a completed command with an unavailable input comparison from an effect whose outcome is unknown. The former reserves the key. The latter needs inspection.

## Premises

- A-1. A committed decision can outlive its ordinary receipt. Its immutable input may be available without a separate hash.
- A-2. A retry can arrive after another writer's change. Reading the latest revision at retry time loses the caller's original precondition.
- A-3. A crash can interrupt publication before the required evidence commits. Elapsed time cannot supply that evidence.

## Effects

- [Protocol](../core/protocol.md#command-idempotency) changes A-PRT-103 through A-PRT-106 and A-PRT-109. A-PRT-112 covers live Turn replay through either source.
- [Communication](../core/communication.md#command-reliability-projection) delegates the retry decision. [Knowledge](../core/knowledge.md) delegates receipt validity in its publication proof.
- The [retained format register](../core/retained-format-register.json) changes only the replay reference in the Light App metadata, business data, Audit and receipts family, field `gapOrLimit`. Its retention and physical format stay unchanged.
- The protocol replaces only the ordinary expiry verdicts in legacy:docs/specs/20260908-generative_kernel_data_operations.md (App identity reuse), legacy:docs/specs/20260908-generative_ui_interaction.md (presentation publication) and legacy:docs/specs/20260713-work_resource_interaction_model.md (work resource command replay).

## Reasoning

[Stripe API v1](https://docs.stripe.com/api/idempotent_requests) illustrates bounded key retention. [Google AIP-155](https://google.aip.dev/155) permits a service-defined interval and current resource projections. The owner can often identify the original result beyond the interval. A guard against an old edit or a second effect remains necessary when it cannot.
