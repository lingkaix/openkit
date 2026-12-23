---
status: Accepted
id: worker_peer_tools_wait_for_shared_sandbox
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "SUPERVISOR 2026-12-23 09:41Z on row 27 of the capability list: they come back when more than one Worker can work in a Sandbox, on the condition that no retained format assumes one Worker for each Sandbox"
discussion: "capability list of the merge, row 27"
supersedes: none
---

# The Tools that show a Worker its peers come back together with a shared Sandbox

## Question

`work.peer.list` and `work.peer.read` let a Worker see the other Workers in its Sandbox. Release 0.2.0-rc.4 served them. One Host runs one Sandbox with one active Turn today, so the list is always empty. Must the two Tools be rebuilt before the merge?

## Options

- Rebuild them now. Rejected. No Worker could get an answer other than an empty list, and no case could show that a true answer is right.
- Offer them and answer with an empty list. Rejected. A Worker would read a Tool that never helps it.
- Keep their contract, do not offer them, and build them with the change that lets several Workers work in one Sandbox. Chosen.

## Criteria

Engineering Doctrine D-P5 and D-P13. `docs/core/lifecycle-contract.json`, the statements on participants of a Sandbox.

## Choice

A Worker is not offered the two Tools, and a call of one is refused as `tool_unavailable`. The change that lifts the limit of one active Turn in a Sandbox brings them back, with a case in which two Workers see each other and a third Worker without read access sees no Thread.

No retained record assumes one Worker for each Sandbox. The limits are values: `sandbox_runtime_records.max_active_turns`, `max_harnesses`, `max_open_sessions`, and the same limits of each Harness. `sandbox_participants` holds one row for each participant, with its own work directory. `worker_storage_contributors` holds one row for each Worker, also with its own directory. Three rules around these rows do hold the present limit, and a later release changes them without a change of any stored row:

- the unique index `worker_storage_contributors_reservation_idx` allows one reserved start for each attached storage;
- the unique index `harness_instance_records_compatibility_idx` allows one Harness of one kind in a Sandbox, which can hold several sessions;
- `worker_storage_bindings.current_work_slot_ref` names one current work directory for each attached storage; the rows of the contributors already name the directory of each Worker, so a later reader takes it from there.

## Premises

1. One Host runs one Sandbox, and one Sandbox runs one active Turn, until that limit is lifted.

## Effects

- `OPENKIT_WORK_TOOL_DEFINITIONS`: `work.peer.list` and `work.peer.read` stay contracts without an implementation.
- `apps/nanocore/src/runtime/worker-tools.test.ts`: the case A-POL-118 shows which Tools a Worker is offered and that a call of `work_peer_list` is refused.

## Reasoning

A Tool that cannot give a useful answer costs each Worker attention and hides that the ability is not there. The records are the only part that cannot be corrected later, so they are checked now.
