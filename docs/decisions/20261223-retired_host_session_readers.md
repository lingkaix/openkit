---
status: Accepted
id: retired_host_session_readers
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, 2026-12-23: remove the Host readers that nothing alive uses, and the view that only they read"
discussion: "Unit T1-RECOVERY-1222 of CLEAN-BASE-1222"
supersedes: none
---

# Remove the readers of the retired Host session dispatch

## Question

The object exchange carries all work between Core and a Host. The earlier session dispatch, its Harness and attempt records and the Core journal around them still stood in the source, although no entry point reached them. Do they stay?

## Options

- Keep them until every retained row that they read has another reader. Rejected. A reader that nothing calls protects no row, and it tells a worker that an old path is alive.
- Keep the files that still state a rule which nothing alive keeps. Chosen for the login of a Harness.
- Remove the rest, with the tests that prove only them. Chosen.

## Criteria

Engineering Doctrine D-P5 and D-P6. Repository rule Q-2.

## Choice

The import graph from every entry point decides, not a text search. The Host session dispatch, the Harness and attempt records, the Core journal around them, the second Workspace reconciliation reader and the small modules without an importer are removed. The rows that they wrote stay as they are. `harness-login-authority.ts` and the files that it needs stay until a live route answers the login request of a Worker.

The view `participant_launches` leaves the NanoHost database by a forward migration, because only these readers used it. The view `harness_residency` stays.

## Premises

1. No entry point imports the removed files, through any chain of imports, at the commit of this record.
2. A view holds no data, so its removal loses none.

## Effects

- `docs/core/module-map.json`: the ports P59, P87, P92, P106, P108, P137, P146, P150 and P184, and the removed files.
- `docs/core/retained-format-register.json`: names the live readers. The original NanoHost retirement inspection has no production reader any more.
- `apps/nanocore/drizzle/extensions/nanohost/0001_drop_participant_launches.sql`.

## Reasoning

A removed file can come back from history when a need appears. A dead file that looks alive misleads every worker that reads it before that day.
