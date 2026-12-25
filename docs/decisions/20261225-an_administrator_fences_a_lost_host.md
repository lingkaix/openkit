---
status: Accepted
id: an_administrator_fences_a_lost_host
date: "2026-12-25"
level: L1
decider: Clean base sprint primary
ruling: "Plan row host-fence-operation-1225 of 2026-12-25: an administrator can declare a Host lost for good through one public operation; stored formats under ENG-FORMAT-GRANT-020-1224"
discussion: "Design note of the unit with two reviews; until then only tests could fence a Host, and nothing released its Sandboxes afterwards"
supersedes: none
---
# An administrator fences a Host that never comes back

## Question

A Host can be destroyed. Core waits for it without an end, which is right for a Host that is away (`A-FLT-54`). How does an administrator tell Core that a Host never comes back, and what does Core do then?

## Options

- Core gives a silent Host up by itself after a longer time. Rejected. Silence does not prove that a machine cannot run again (`A-FLT-18`).
- The administrator releases each Sandbox. Rejected. It asks for many decisions about one fact, and none of them ends the Host.
- One operation fences the Host, and Core releases everything from that fact. Chosen.
- The store of the Host keeps who decided. Rejected. The Audit is in the Core store, and a second record of the person could differ from it.
- Offer the decision for every Host with the word of the administrator, as the lifecycle contract allows (edge `H3`). Rejected for now. A Host that works can be switched off first, and one that is only refused still has everything.

## Criteria

Engineering Doctrine D-P5, D-P8 and D-P15; `AGENTS.md` S-1, S-2 and S-5.

## Choice

`nanohost.fence-read` shows what the decision ends, and `nanohost.fence` decides it for exactly that view. The decision takes three commits: the request in the Core store, the decision with all its effects in the store of the Host, and the outcome in the Core store. At most one request for a Host is open, and only that one can fence it. Core writes a missing outcome at its start, before the next request, and before it releases a Sandbox. The outcome in the Core store is the proof for the release, because a write in the store of a Workspace can read the Core store and not the store of the Host.

Core refuses the decision while the configured Host is online, while a connection of the Host answers, and until neither a connection nor a call of the Host was heard for ten minutes in this process. A call counts also when Core refuses it, for example for its release or for a Token that expired. A call with a withdrawn Token does not count, so `nanohost.decommission` is the way for a machine that nobody can switch off. What was heard before the withdrawal still counts, so the ten minutes start there. Only the session of a signed-in administrator can decide, and no access Token, because an agent can hold one.

## Premises

1. A Host that Core refuses for its release ends, and its service starts it again after at most five minutes. With its start and its stop this is shorter than ten minutes.
2. A Host whose Token expired calls once and is not started again. No waiting time finds it, so the view names the expired Token and the way back.
3. The administrator knows that the machine cannot run again. Core cannot check it.

## Effects

- `packages/app-api-schemas/src/host-fence-operations.ts`: the operations `nanohost.fence-read` and `nanohost.fence`.
- `docs/core/lifecycle-contract.json`, edges `H3`, `H4` and `S13`: no change. The product offers `H3` only for an online Host that the configuration no longer names.
- `docs/core/fault-tolerance.md`, `A-FLT-18`: names its deciding tests. The rule does not change.
- `docs/core/retained-format-register.json`: the Audit actions `nanohost.fence-request` and `nanohost.fence` are a retained format.
- The end of a Turn no longer promises that the next Task brings its files without a condition: it says "if its Host is still there". Texts that are stored already stay as they are.
- A Turn in a Thread whose storage was on a fenced Host fails with `recovery_required` as soon as it gets a place on the next Host. The text says that the conversation never continues, and whether files were lost with it.

## Reasoning

`A-FLT-63` asks for an intent and an outcome when one decision changes two stores. An open request that wins alone gives both without a new field in the store of the Host, and the Audit names the person who decided also when somebody else asks next.
