---
status: Accepted
id: capability_negotiation_waits_for_a_consumer
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222 unit 11 XM1 brief, 12-24"
discussion: "CLEAN-BASE-1222 canary meta-capabilities-1224 XM1"
supersedes: none
---

# Capability negotiation waits for a consumer

## Question

The Core client carried `supports`, `require`, `refresh`, and `CapabilityRequiredError` helpers for `/api/meta` capability flags, but no production caller used them. Should that consumerless negotiation machinery stay as reserve, or should it return with its first real consumer while the existing `/api/meta` wire remains untouched?

## Options

- Keep the client helper as protocol reserve. Rejected. The helper presents an enforcement boundary that no caller uses.
- Delete the client helper together with the NanoCore local rule about capability flags. Rejected for this decision. The helper is consumerless, but that rule speaks about the `/api/meta` wire field itself; the wire field and Core capability-discovery text stay or change together under their owning contract decision.
- Delete only the client negotiation helper, its tests, and its package documentation line, and keep the existing `/api/meta` response shape unchanged. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P13. `AGENTS.md` Q-2 and DA-3: code is disposable, dead machinery is deleted, and a mechanism needs a present consumer.

## Choice

- `createCoreClient` no longer exposes `client.capabilities`; `CapabilitiesClient` and `CapabilityRequiredError` are removed from the package public surface.
- The `/api/meta` response schema, the capability flags it currently carries, the Core protocol capability-discovery text, the NanoCore local capability-alignment rule, the diagnostics projection, and the operator doctor output are unchanged by this decision. Any deletion or redesign of that wire contract remains with its owning contract decision.
- When a production feature needs capability negotiation, the first real consumer and its contract case decide the smallest helper that returns.

## Premises

1. A direct census found no production caller of `client.capabilities`, `supports`, `require`, or `CapabilityRequiredError`; only tests exercised them.
2. `/api/meta` itself remains consumed for protocol-version admission and connection diagnosis independently of the capability helper.
3. The capability flags and their discovery semantics have a Core protocol owner outside the client helper.
4. The operator doctor passes the wire field through diagnostically, but no production feature uses the deleted helper as an enforcement or negotiation mechanism.
5. Reintroducing a small client helper with its first consumer is cheaper than maintaining a speculative enforcement interface.

## Effects

- `packages/core-client/src/capabilities.ts` is deleted, and `packages/core-client/src/client.ts` and `src/index.ts` no longer compose or export the negotiation helper. The generated administrator CLI is a downstream projection of the package.
- Exactly two test cases are retired because the mechanism they tested is retired and had no consumer: `exposes first-class capability discovery helpers` in `packages/core-client/src/client.test.ts`, and `throws CapabilityRequiredError with the missing flag when require is called before refresh` in `packages/core-client/src/transport.test.ts`. One composed-client property assertion for `client.capabilities` is removed with them; the remaining composed-client and transport cases continue to cover the client seams that stay.
- `packages/core-client/README.md` no longer documents `client.capabilities`.
- No `/api/meta` response field, server/local publication rule, Core protocol anchor, NanoCore local agent rule, diagnostics field, operator doctor output, or product feature gate changes.

## Reasoning

A negotiation library without a caller does not negotiate anything. Keeping it as apparent enforcement invites future callers to depend on semantics that have never been exercised in production. Deleting only the consumerless helper keeps the existing discovery wire and its owning rules untouched, while leaving the wider protocol question in its owning layer. The first real consumer can reintroduce exactly the negotiation shape it needs, with its behavior proven then.
