---
status: Accepted
id: launch_evidence
date: "2026-12-12"
level: L2
decider: SUPERVISOR
ruling: "ENG-AGENTSESSION-CUT-1212 and SUP-AS-REVIEW-1212"
discussion: "AgentSession cut review A1 and O2"
supersedes: none
---
# Recover Native Sessions from Original Run Evidence

## Question

Which evidence identifies the original launch after the participant takes a new run or exits?

## Options

- A storage attachment alone cannot locate the native handle.
- A mutable launch pointer can move to a newer package before recovery.
- The original T1 and its conditional session report keep the exact launch evidence. Chosen.

## Criteria

T1 establishes the run. T5 permits reentry. L0 requires a decision by original key. The native reader needs the original launch identifier and handle digest.

## Choice

The Thread points to the last accepted report by run. T1 records the participant, admission and launch evidence. The report binds the native digest to that launch, package and storage attachment. A late report remains historical. Checkpoint recovery uses the original attempt, terminal Turn and release evidence.

## Premises

A later run can start before its first report. Reclaiming an idle process does not change an earlier Turn outcome.

## Effects

This replaces the storage locator choice in [Thread binding](20261212-thread_binding.md). Login handoff still checks the exact grant, receipt and physical release. The package path and native digest keep their existing meanings.

## Reasoning

The Workspace keeps the evidence needed after the Native binding is gone. A Thread pointer grants no execution authority.
