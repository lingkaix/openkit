---
status: Accepted
id: worker_child_activity
date: "2026-12-26"
level: L1
decider: HOST-LEAD
ruling: "sprint-host 4.5, HOST-LEAD 2026-12-26 14:13Z accepted the revised turn.read shape from QUALITY-LEAD 14:11Z after the survey of Pi, Codex and OpenCode."
discussion: "sprint-host 4.5, child activity survey and first reading by REVIEW-HOST-DATA-QUALITY on 2026-12-26"
supersedes: none
---

# Child activity in a Worker Turn

## Question

How can a person watching a Worker tell how many helpers are running and whether one failed without reading their conversations?

## Options

- Create a Turn for each helper. Rejected because Core scheduled only the Worker.
- Show the native reports. Rejected because they can contain private text and describe the same helper many times.
- Summarize observations on the authorized Turn read. Chosen because the Worker already reports parent links, phases and collection gaps.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. Runtime Model A-RUN-17.

## Choice

The App read projects counts and a bounded list of states and observation times, following the example of the App-only preparation result on the same read. The counts include observed children beyond the list. Their sum tells the reader when the list is cut. Separate reporting states distinguish incomplete evidence from a Harness that reports no child activity and from a measured zero.

## Premises

1. The Worker sends one opaque origin reference across updates to the same child. OpenCode also describes preexisting sessions before child collection begins.
2. A child can serve another native Turn. Only closing the child establishes its end. Ending the parent Turn leaves no current evidence that a child still runs.

## Effects

- `packages/app-api-schemas/src/turn-operations.ts` adds optional `AppTurnReadProjectionSchema.childActivity` to `turn.read`. The generated OpenAPI document and administrator CLI follow the schema.
- The Worker protocol, retained Turn and Item records, permissions and lifecycle are unchanged.

## Reasoning

Keeping the fold in the storage worker bounds the work on a polling read and keeps private origin references out of the response. Active and failed children come first so a long list of ended children cannot hide them.
