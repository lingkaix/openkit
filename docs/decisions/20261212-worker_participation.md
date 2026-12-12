---
status: Accepted
id: worker_participation
date: "2026-12-12"
level: L2
decider: SUPERVISOR
ruling: "ENG-AGENTSESSION-CUT-1212 and SUP-AS-REVIEW-1212"
discussion: "AgentSession cut review A1 through A3 and O1 through O4"
supersedes: none
---
# Separate Worker Participation from Turn History

## Question

Which records decide Thread continuity, live occupancy and the launch that produced a Turn?

## Options

- A separate AgentSession lifecycle duplicates the state of the participant and can outlive the evidence for its run.
- Keep one participant lifecycle and use the original admission for historical attribution.

## Criteria

A Thread can resume after a process exits. Two competing launches cannot both occupy its place. A later run cannot release an older run or change the evidence for a completed Turn.

## Choice

The Sandbox participant owns membership and current occupancy. JOIN or BIND assigns a place. A successful start charges the active Turn. A clean terminal inspection, close or covering physical proof releases the matching charge once. A Harness handle holds runtime data. The Thread refers to its prior run report as specified in [Launch Evidence](20261212-launch_evidence.md).

## Premises

A queued Turn can precede Worker admission. The launch identifier already exists before JOIN. The package, Vault receipt and native handle use that identifier. Reconnection still requires a separate proof contract.

## Effects

- [Runtime Model](../core/runtime-model.md#worker-continuity) owns continuity. The original T1 supplies the participant and launch for a Turn. This replaces the launch column and launch index described in [Turn State](20261212-turn_state_column.md). The active Thread index remains.
- [Protocol](../core/protocol.md) omits the former product object and its event stream. Worker inventory shows participant state and Turn occupancy. Cleanup reads the handle and participant. A public Turn carries no launch identifier.
- [Storage](../core/storage.md) keeps admission and execution history in the Workspace and residency in Native. A portable export verifies required traces against original admissions and package publication. It excludes local authority and attachment references.
- The object model and retained format register follow these owners. Communication, Evidence, Policy and Mediation use the launch for attribution and the participant for current placement.

## Reasoning

A reusable process can serve sequential Turns. A participant can leave before a reader needs an earlier report. The original admission remains stable across both events.
