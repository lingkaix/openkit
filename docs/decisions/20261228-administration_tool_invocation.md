---
status: Accepted
id: administration_tool_invocation
date: "2026-12-28"
level: L2
decider: Engineer
ruling: "ENG-POLICY-ONE-TRUTH-1228 (65ee8ea1), SUP-M6-CALL-IDENTITY-SCOPE-1228, LINE-M 1242 and 8eb925ff"
discussion: "sprint-c-one-truth-1228.md, sprint-c-one-truth-r1-1228.md, sprint-c-history-interface-1228.md"
supersedes: none
---

# Identify the original Administration Tool invocation

## Question

How can History tell two equal proposals in one Turn apart after an acknowledgment is lost?

## Options

The provider can replace a call identifier on a later response. A digest alone collapses equal inputs at different positions. Counting stored calls misses intervening Tools and cannot recover the order. A second list on the Turn would require two owners to agree on the original invocation.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, A-EVO-15–17 and A-EVD-4/7/8 govern the retained evidence and its disclosure.

## Choice

The original Workspace capability call carries its position in the Turn and a digest of the validated input. The proposal creates a Workspace Artifact, so it uses the existing Workspace family. The position admits one winner even when another request presents different arguments. Neither field proves that a caller may dispatch the Tool or publish a Policy.

## Premises

1. The original Turn counts admitted Tools across responses and reminders. Equal arguments can occur twice.
2. The Workspace journal excludes an older binary before it reads or writes the upgraded database.
3. Native copies preserve the private binding. A sanitized export cannot prove an invocation.

## Effects

- `apps/nanocore/drizzle/workspace/0012_administration_tool_invocation.sql` and its journal add nullable `capability_calls.step_ordinal` and `invocation_input_hash`, the paired constraint and the unique Workspace, Turn and position index. The old rows keep both fields null. Core has no such columns.
- `apps/nanocore/src/storage/schema/capability-usage-ledger.ts` describes the Workspace columns. `apps/nanocore/src/capability/gateway-copy.ts` omits them from exports. The existing call identifier, request identity and seven ledger families remain unchanged.
- The Capability calls and Usage and Native migration journals entries in the retained format register identify the change. The storage tests in `administration-policy-history.contract.test.ts` and `layout-report.test.ts` check the persisted format and journal order.

## Reasoning

One position can be claimed independently of argument equality. The input digest lets History check what occupied it without disclosing the arguments in the usage ledger.
