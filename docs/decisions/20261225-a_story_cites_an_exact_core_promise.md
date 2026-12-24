---
status: Accepted
id: a_story_cites_an_exact_core_promise
date: "2026-12-25"
level: L1
decider: Documentation truth sprint primary
ruling: "SUPERVISOR, 2026-12-24: approved that the truth check accepts an exact Core promise in docs/core as the target of a citation, and that a missing or wrong ID still fails"
discussion: "All 13 stories cited archived specifications or whole Core documents; 12 of them had no exact owner in the truth index"
supersedes: none
---
# A story cites an exact Core promise

## Question

A story names what it proves in `anchors`. The check accepted only members of the lifecycle contract there, so most stories named archived specifications. What may a story cite, and where do the rules for stories live now?

## Options

- Keep the archived citations until every contract has a new home. Rejected. A reader cannot open them in the repository, and nothing notices when the promise changes.
- Enter every Core promise in the truth index. Rejected. An edit of any promise would change the generated file, although no story uses it.
- Accept every Core promise as a target and enter only the cited ones in the index. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P11; `AGENTS.md` DM-1 and DM-8.

## Choice

A story cites a promise by its ID, for example `A-PRT-58`. The check reads the promises from the list items of `docs/core/*.md` that end with a trace tag. An ID that no document states fails, and so does an ID that a document only mentions. The stories cite the promises that their outcome predicates decide. Where Core has no exact promise yet, a story keeps an `unresolved:` marker with the Core document, which stays a counted gap.

## Premises

1. Every Core promise is one list item with one trace tag, as `docs/core/README.md` says.
2. The archived story acceptance specification binds until its rules have a new home (`AGENTS.md` DM-8).

## Effects

- `scripts/lib/truth-targets.mjs`, `scripts/lib/truth-model.mjs` and `scripts/lib/story-metadata.mjs` accept a stated promise. `tests/truth-framework.test.mjs` has an accepted, a missing and a merely mentioned one.
- `tests/stories/README.md` is the home of the rules for admission, roles, predicates, results, repeated runs and evidence. Three accepted rules of the archived story acceptance specification were never built and are not in the guide: four numbers about friction for each story revision, a kept sample of the evidence of passed runs, and a telemetry collector for each run. All three are ended: issue #754, closed not planned 2026-12-06; SUP-STORY-RUN-RULES-ENDED-1224. No other rule of it remains. Its list of ten stories is history; the directory holds the stories.
- The front matter of the 13 stories cites promises, contract members and open gaps, and no archived document.

## Reasoning

A citation is useful when it fails at the moment the promise goes away. An exact ID does that; the name of an archived document cannot.
