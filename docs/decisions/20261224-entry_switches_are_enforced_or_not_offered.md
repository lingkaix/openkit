---
status: Accepted
id: entry_switches_are_enforced_or_not_offered
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "No administrator switch validates and does nothing. A switch is enforced where its route does its work, or it is not offered."
discussion: "Exposure census of 2026-12-24, finding XG1."
supersedes: none
---

# A switch of an entry is enforced, or it is not offered

## Question

The server Policy accepts a control that turns a group of entries off. Of the seven groups outside the operations, only the entry for agents that people connect checked its control. The controls for the model gateway, Discord, the events of a Thread, the Tools of Workers, Worker control and the Host transport were stored and had no effect. Several entries of the table named paths that Core does not serve. Which groups keep a switch, and what keeps the table true?

## Options

- Enforce all seven groups. Rejected. Core stops Workers, takes their results and recovers their files through Worker control and the Host transport, so these two switches would cut the only path on which the work ends. The accepted clause on route-group switches refuses such a mapping.
- Check every route in one middleware before the handlers. Rejected. A call that waits for an approval and a stream that is already open need the check again before each effect, and a self-authenticated entry would answer about its switch before it knows who asks.
- Compare the table and the routes in a repository script. Rejected. The routes exist only in the composed application, so a script would keep a second list of them.
- Refuse a stored Policy that still holds a control of a group without a switch. Rejected. Core would refuse the whole document, so ordinary work would stop for everybody, and the governed change could not remove the control.
- Enforce five groups at the place of the effect, offer no switch for the two private ones, and compare the table with the composed routes when Core starts. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P15. The archived accepted clauses "Route-Group Switches" of `legacy:docs/specs/20261109-runtime_security.md` and "Exposure Switch Descriptors" of `legacy:docs/specs/20261002-operation_definition.md`: admission enforces the current control, work that waits checks it again before its effect, a missing mapping fails closed, and a switch cannot cut its own recovery.

## Choice

The groups `llm-gateway`, `thread`, `mcp`, `discord` and `worker-mcp` keep their switch. The groups `worker-control` and `nanohost` have an owner and no switch; the private listener alone serves them. A new route without an entry in the table, or an entry without a route, stops the start of Core.

## Premises

1. The public listener answers 404 for the paths of the private listener, so the two groups without a switch are not reachable from outside (`nanohost-listener.ts`).
2. Authored configuration has no compatibility obligation before the first stable release (`docs/core/contract-evolution.md`, A-EVO-7). Reading the two stored groups costs one line and keeps a server at work.

## Effects

- `NON_API_EXPOSURE_METADATA` in `packages/protocol/src/operations.ts` lists the served routes under their real paths.
- A change of the server Policy that adds or changes a control for `worker-control` or `nanohost` is refused with `policy_switch_not_offered`, which names the group and the statement. A control that an earlier version stored stays readable, turns nothing off as before, and an administrator can remove it by an ordinary change.
- `SwitchableRoute` names each route that can be turned off. The contract case has one use of each of them, so a new one does not compile without its proof.

## Reasoning

An administrator uses such a switch when something is wrong and a new release takes too long. A control that is stored and does nothing is worse than none, because the administrator then stops looking. The optional check parameters of the gateway and of Discord let the composition forget them, so they are now required, and the start of Core compares the table with what it serves.
