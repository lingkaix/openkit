---
status: Accepted
id: model_availability
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD
ruling: "fresh-defaults-last-round-1226, including the December 26 rulings on the Knowledge Manager default, diagnostics.app and the Models and providers notice"
discussion: "review-sprint-connect-fresh-defaults-a382b3c377-1227, findings 1, 2, 3 and 5"
supersedes: none
---
# Core explains whether the chosen model can run

## Question

How can someone tell why a model cannot run, even when the Gateway exports no routes or a Worker loses supply after admission?

## Options

- Reconstruct availability from route diagnostics in the browser. Rejected because those rows omit facts about nested models and disabled routing.
- Choose wording by the reader's privileges. Rejected because a Turn can have several readers.
- Check the exact configured name, the effective allowance and the current supply in Core. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P15, with A-MED-19, A-MED-21 and A-EVO-29.

## Choice

Core distinguishes a missing model, a model the Agent or role does not allow and a model with no usable provider. A missing choice has no model name. The existing fallback for an unset shipped Knowledge Manager profile stays in place. Models and providers invites a connection only when no model is usable.

## Premises

1. The configuration retains each name even when the live catalog is empty.
2. A shared Turn can outlive the supply and the permissions of the person who started it.

## Effects

- `packages/app-api-schemas/src/diagnostics.ts` adds `diagnostics.app.gateway.modelNotice`. The OpenAPI document, the administrator CLI, the operation digest and the draft breaking list reflect the field.
- `apps/nanocore/src/contract/fresh-server-defaults.test.ts` checks the chosen name and reason in `conversation.targets`, `turn.start`, `turn.read` and `diagnostics.app`.

## Reasoning

Like the start-wait messages in `conversation/targets.ts`, the message comes from Core. The Gateway already knows which route it can select. The Web can display that answer without inspecting the wording or choosing a route.
