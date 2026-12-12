---
status: Accepted
id: harness_protocols
date: "2026-12-12"
level: L2
decider: engineer
ruling: ENG-ACP-D123-1212, ENG-ACP-DRIVER-IFACE-1212, ENG-ACP-V2-YARDSTICK-1212, ENG-SHAPE-GUIDE-1212
---

# Own Worker Contract, Native Runtime Interfaces, ACP v2 As The Yardstick

## Question

Which protocol carries Worker control from NanoCore to the Harness, which interface does each adapter use to reach its runtime, and what role does the Agent Client Protocol (ACP) play?

## Options

- ACP v2 as the skeleton of the whole chain. Rejected for the NanoCore to Harness segment: none of its 7 operations and 11 events maps to ACP v2 unchanged, 10 have no ACP equivalent (inspect, steer, drain, readiness, heartbeat, Item completion, artifacts, observations), and the rest need `_meta` extensions that carry fields without validation. Both ends of that segment are OpenKit, so a standard brings no third-party peer.
- ACP bridges for every runtime. Rejected: for Codex, OpenCode, Pi and Claude Code each measured bridge loses exact Turn addressing or the distinction between terminal causes, and adds a process. The Codex, Pi and Claude Code bridges are also separate releases to track; the OpenCode `acp` command ships inside its own CLI. Paseo and T3 Code reach these runtimes natively.
- A generic ACP driver now. Rejected: only one ACP runtime (dsh, disabled) exists; a shared driver needs the interactions and failures of two real peers.

## Criteria

Control of the guarantees that the Worker contract needs (terminal bound to the Core Turn, completion distinguished from abort, error and unknown, exact-Turn steer and interrupt, drain), the fewest moving parts and upstream dependencies, and a standard vocabulary where a standard exists.

## Choice

The NanoCore to Harness segment keeps the own Worker contract in `packages/worker-protocol`. Its Item content shapes and names align with the ACP v2 `session/update` content types; the alignment changes no retained format. Each adapter uses the interface that proves the needed behavior with the fewest extra dependencies: Codex, OpenCode and Pi native; Claude Code is checked first through its Agent SDK; dsh keeps its official ACP interface and stays disabled; Antigravity is decided when it is integrated. ACP v2, schema `v2.0.0-beta.7`, is the yardstick: `packages/worker-shim/src/adapters/acp-v2.ts` names its features and the Worker guarantees outside it, and each adapter is measured against them. The same file gives the shape of a future generic ACP v2 driver without an implementation. Worker admission keeps its core conditions; its qualification cases are derived again from the Worker contract, each positive case paired with a negative case that could misjudge it. A controlled configuration only limits what a qualification proves, a startup check never admits a runtime alone, and qualification, production admission and release acceptance stay separate.

## Premises

Antigravity and Claude Code are not open source. ACP v2 is a Preview with remote transport still in Draft. The repository ACP SDK predates schema beta.7.

## Effects

- `packages/worker-shim/src/adapters/acp-v2.ts` is the seam and the measurement shape. The [Worker Shim README](../../packages/worker-shim/README.md) points to it.
- [Communication](../core/communication.md) keeps its rule that ACP is used only where a runtime's native interface is ACP.
- The S1 part of the ACP-skeleton direction is replaced; its S2 part matches this choice.

## Reasoning

A protocol standard pays off when independent parties implement the other end. The NanoCore to Harness segment has none, and its hardest parts (durable receipts, unknown outcomes, leases, drain) are the parts ACP does not define. Between the Harness and a runtime the standard pays off only where the runtime's primary interface is ACP; ACP-first clients still maintain large per-runtime bridges and failure patches. Naming ACP v2 now gives future workers one vocabulary and one measure for every runtime.
