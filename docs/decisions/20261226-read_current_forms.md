---
status: Accepted
id: read_current_forms
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-DROP-OLD-NOW-1226, 2026-12-26. QUALITY-LEAD confirmed the Goal response and the four settled operation changes on 2026-12-26."
discussion: "Pre-release format review of Gateway settings, Goal Task links, Workspace exports and recorded decisions, 2026-12-26"
supersedes: "20261224-goal_work_starts_under_its_plan premise 1 and both Effects making intentRevision optional, 20261225-gateway_route_layers choice 5 on startup conversion, and the comparison of unrecorded rules in 20261226-permission_decision_evaluated_rules"
---

# Read the forms written by the current release

## Question

Which earlier forms does Core still need to read before the storage cutover?

## Options

- Convert settings on startup and infer missing facts when reading a record. Rejected because that changes an authored file on read and can attribute a rule or an intent the writer never recorded.
- Use the current writer's schema at each boundary. Chosen because the first installation starts with the current formats.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6 and D-P13. Contract Evolution A-EVO-18, A-EVO-26 and A-EVO-29. Protocol A-PRT-103, A-PRT-126 and A-PRT-127.

## Choice

The Gateway uses the same schema at startup, on reload and for a draft. An invalid file keeps its bytes and the diagnostic points to the file and field. A Goal Task identifies both its Plan and the intent revision that authorized the work. The stored link, Workspace copy and Goal response use the same requirement.

A permission decision without a recorded evaluation has an unknown rule list. A completed catalog command takes its input digest from publication evidence. An admission still uses the summary that its writer records. An export counts the numbered observations against the first omission on the Turn.

## Premises

1. The cutover admits no predecessor Data Root. A Workspace export is opened from a stored record in that root or its own staging area.
2. Both paths that link a Task to a Goal write the intent revision. A missing revision indicates a damaged link even when its Plan still matches.
3. The current writer stores one truncation summary on the Turn. Core adds capture rows that have no intake number.

## Effects

- `StoredGoalCardTaskV1Schema.intentRevision` in `goal-retained-v1.ts` and `GoalTaskLinkSchema.intentRevision` in `goal-records.ts` are required. This replaces premise 1 and both optional-field effects of [the launch decision](20261224-goal_work_starts_under_its_plan.md). Its launch checks stand.
- The `tasks` entries in `GoalViewSchema` carry the revision. The settled digests for `goal.create`, `goal.plan.approve`, `goal.completion.accept` and `goal.read` change in `scripts/operation-stability.json` and the breaking list. The protocol version is coordinated for the release.
- The Gateway configuration contract in `packages/config-schema/src/gateway.ts` has one file schema. The conversion in [the routing decision](20261225-gateway_route_layers.md) ends. The layered routing strategies and transcription controls stand.
- In the retained format register, the Core permission decisions reader reports an unknown list for absent rule evidence. The Work observations entry describes the export count. The export checks compare the current records file to the Turn. The two predecessor export cases and their repeated summary checks retire. A current export that also contains the first omitted observation contradicts its Turn.
- Assistant answers use the identity written by `conversationAnswerId`. Workspace deletion uses the actor's original key. A Worker context with a search trace carries its content digest. The appearance store restores the current mode and style.

## Reasoning

The same schema already checks an ordinary Gateway reload and the same stored link parser checks a Workspace copy. Using those readers removes a second interpretation of the same input. A known completion with unprovable input still occupies its request key.
