---
status: Accepted
id: workspace_repository_supply_carry
date: "2026-12-06"
level: L1
decider: supervisor
ruling: "GOV-DOCS LAND MERGE (SUPERVISOR 12-06 04:58Z)"
supersedes: none
---
# Workspace Repository Supply Carry

## Question

Where do the Workspace repository supply clauses that main added to four archived specifications live after the legacy reset removes those specifications?

## Options

- Re-create the specifications. Rejected: root `AGENTS.md` DM-8 forbids a new specification, and the archive keeps the removed bytes read-only.
- Add the register row to `sqliteAuthorityFamilies`. Rejected: the family is a configuration file, a wire operation, and a root identity, not a SQLite table.
- Carry the contract section to the Core document of the catalog's aspect, and carry the register row to its own array in the retained-format register. Chosen.

## Criteria

- Root `AGENTS.md` DM-1, DM-8, DA-1, DA-2, and T-7.
- The ruling named in the front matter.

## Choice

The "Workspace Repository Supply" contract section moves to `docs/core/agent-supply.md`, because the archived catalog specification has the `agent-supply` aspect. The retained-format row moves to `workspaceRepositorySupply` in `docs/core/retained-format-register.json`, with the same row fields as the SQLite rows. The two one-line edits to the session materialization and Task Mode specifications are not carried: no current owner states the replaced sentences, and the carried section states their new meaning.

## Premises

- none registered

## Effects

- `docs/core/agent-supply.md`: new section "Workspace Repository Supply".
- `docs/core/retained-format-register.json`: new member `workspaceRepositorySupply`.
- `tests/retained-format-register.test.mjs`: a test keeps that row and its owner heading.
- `tests/stories/supply-a-workspace-repository.story.md`: `contracts` names `docs/core/agent-supply.md` and the two archived specifications as `legacy:` markers.
- `tests/stories/archive-delete-and-restore-workspace.story.md`: references to removed specifications are `legacy:` markers.
- `apps/nanocore/README.md`: the repository supply link points to `docs/core/agent-supply.md`.

## Reasoning

The archive tag holds only the pre-reset bytes, so the clauses that main added after the reset would have no home without this carry. The carried text keeps its wording; only its links and one scope sentence change.
