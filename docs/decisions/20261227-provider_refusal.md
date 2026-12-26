---
status: Accepted
id: provider_refusal
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD
ruling: "provider-refusal-1226, December 26 ruling on HTTP 402, HTTP 404 and the closed Provider failure kinds"
discussion: "provider-refusal-1226, REAL-SYSTEM-R1 report of two throttled routes followed by a missing model"
supersedes: none
---
# The Gateway can advance past a missing model

## Question

What can the Gateway try when a provider has withdrawn a model or requires payment, and what can a person learn when no member answers?

## Options

- Stop at a missing model. Rejected because another eligible member can still meet the same request.
- Use status numbers from a provider message. Rejected because the message cannot establish an HTTP response.
- Add a retained failure kind for each response. Rejected because existing kinds and the attempt's HTTP status distinguish the cases.
- Use the observed response for routing and the last closed failure kind for the person. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P15, with A-MED-19, A-MED-20 and A-FLT-56.

## Choice

A provider's HTTP 402 consumes the existing exhausted allowance rule. HTTP 404 is a refusal that allows advancement when failover is enabled and output has not begun. Neither response authorizes an ordinary retry of the same member. Safety refusals and invalid requests remain terminal.

## Premises

1. The stock adapters can report an HTTP response before they turn the error into a message.
2. A Turn can have readers who cannot inspect the provider or its routes.

## Effects

- `legacy:docs/specs/20260526-llm_gateway_responses_api.md`, Failure Kinds And Advancement, rows `quota_exhausted` and `refused`. The executable cases in `apps/nanocore/src/llm/gateway-execution.test.ts` cover both responses and the output boundary.
- `apps/nanocore/src/contract/a-turn-says-when-its-model-cannot.test.ts` covers the shared explanation in `turn.read` for a Worker and the Assistant. A failed Worker call carries the existing Gateway code in its existing error field. Retained records need no conversion.

## Reasoning

The Gateway already owns the choice of member and the last failure. As for an unsupported Gateway feature, Worker closeout consults the last model call of that launch. A fixed explanation gives each reader a next step without repeating private provider text.
