---
status: Accepted
date: "2026-11-29"
decider: Coordinator, relaying the design review ruling for issue 770
---
# Codex Preparation Warning Carriage

## Decision

For #770, the coordinator relayed the design-review ruling and authorized the optional diagnostic. The source instruction was: “Add an optional `diagnostics` member to the shared turn.start refusal (HarnessRefusedBodySchema and its retained result_json read-back) carrying ONE bounded, redacted native_config_collision warning, only for the Codex config-collision turn.start / refused / dependency_failed case.”

The source acceptance was: “Acceptance: trigger the original collision, read one safe warning from the shared refusal and from the same receipt's read-back; an old receipt without the member still reads as before.” These English instructions preserve the scope of the relayed ruling without attributing authorship to an unnamed engineer.

[Worker Control Protocol](../specs/20260703-worker_control_protocol.md#codex-preparation-warning) owns the carriage. [Codex Worker Adapter](../specs/20260716-codex_worker_adapter.md#deviations-from-the-base-contract) owns the native collision.

## Reason

The adapter already reports the protected MCP collision, but its warning was lost before the shared refusal. The startup-failure explanation admits Git evidence, not this warning. A separate log or adapter-local error does not preserve the warning in the shared refusal and its retained receipt. This change does not add a user-facing Turn error projection.

The generic native diagnostics envelope permits paths and unbounded text. Forwarding that envelope would expose data unrelated to the refusal. A fixed rename hint removes authored identifiers and exception text instead of trying to redact arbitrary native content.

The member is optional so retained receipts without it preserve their original reason. The change leaves disposition, reason, stage, receipt identity, raw fingerprint verification and replay rules unchanged. No enum or label value changes.

## Rejected Alternatives

- Forward the generic exception or diagnostics array: the content is not bounded or safe for the shared boundary.
- Put the warning in the Git startup explanation: that shape has a different owner and meaning.
- Rely on final-status diagnostics alone: the shared refusal and its retained read-back would still lose the warning.

## Revisit When

A different refusal needs a diagnostic that the existing fixed hint cannot express. That case requires its own accepted scope and safe content boundary.

## Affected Owners

- [Worker Control Protocol](../specs/20260703-worker_control_protocol.md)
- [Codex Worker Adapter](../specs/20260716-codex_worker_adapter.md)
