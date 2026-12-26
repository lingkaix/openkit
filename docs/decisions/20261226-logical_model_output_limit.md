---
status: Accepted
id: logical_model_output_limit
date: "2026-12-26"
level: L1
decider: Gateway owner (CONNECT-LEAD)
ruling: "ENG-ROLE-COORD-SUPERVISOR-1226 (design inside a line is decided by its owner with its reviewer); reviewer REVIEW-ACCESS-CONNECT-KNOWLEDGE"
discussion: "logical-model-limits-1226"
supersedes: none
---
# The Output Limit of a Logical Model Leaves Room for Input

## Question

A Logical Model has one context and output contract for all its members. Which output limit does it state when its members state their limits in different ways: one shares its context window between input and output, or states no output limit, and another has a separate output limit?

## Options

- Take the smallest context and the smallest output, each for itself. Rejected. The two numbers can come from different members. With a window of 32,768 shared by one member and a separate output limit of 30,720 of another member, 2,048 tokens remain for input, and no run can start, although each member alone works.
- Refuse such a configuration. Rejected. Each member is valid, and a member that becomes available later would make a stored configuration invalid.
- Reserve less than the stated output without telling the model. Rejected. The model could then write past the window of the member.
- Send the limit only when the selected adapter would reserve more by itself. Rejected. Adapters differ: one sends nothing, another always writes the full limit of the model, so the result depended on the adapter and on the order of the members.
- Lower the output limit of the contract when it would take the input room of the member with the smallest window, and send that limit with the request. Chosen.

## Criteria

Engineering Doctrine `D-P1`, `D-P6`, `D-P15`; `AGENTS.md` `DA-1`, `DA-4`, `Q-2`; `docs/core/mediation.md` `A-MED-20`.

## Choice

1. A single member keeps its own limits. Of several members, context is the smallest context. When every member shares its window and reserves the same answer room, the contract shares its window too. Otherwise output is the smallest separate limit, or 32,000, the adapter's default, when none is stated; it is lowered so that input keeps the compaction threshold and three quarters of the smallest window, but never more than every member keeps alone. Members that all have separate limits keep the smallest one.
2. A Worker request without an output limit is sent with the limit of the contract when that limit is separate and the selected model could write more, also when the model shares its window. A limit that the Worker sends stays. The numbers are those that the Turn started with.
3. An output limit of 0 in the model catalog means that no limit is known.

## Premises

1. A model whose output limit reaches its context window shares one window between input and output.
2. A shorter possible answer is better than a run that cannot start.
3. A model without a stated output limit works alone with the adapter's default; beside a smaller window it needs a number too.

## Effects

- `legacy:docs/specs/20260526-llm_gateway_responses_api.md`: the clause "minimum known output" is replaced by choice 1 and 3; the rest stays in force.
- `apps/nanocore/src/llm/logical-models.ts`, `apps/nanocore/src/llm/pi-ai-client.ts`, `apps/nanocore/src/llm/gateway-routes.ts` and `apps/nanocore/src/llm/provider-dispatcher.ts` realize it.

## Reasoning

The contract is a promise in two directions: input up to the context minus the output limit is accepted, and an answer up to the output limit is possible. Both must hold for every member, so the limit that is stated, the limit that is reserved and the limit that is sent have to be the same number. The size of the input part follows the rule that already bounds the answer room of a shared window to a quarter of it.
