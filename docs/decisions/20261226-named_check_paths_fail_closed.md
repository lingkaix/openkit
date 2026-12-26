---
status: Accepted
id: named_check_paths_fail_closed
date: "2026-12-26"
level: L1
decider: sprint-quality primary (QUALITY-LEAD)
ruling: "brief-quality-move-1226: bring origin/ag/check-named-paths-exist-1226 onto the newest dev and add the decision record that P-12 asks for"
discussion: "sprints-rc8/evidence-one-owner-directories-1226.md section 3; approved commit 2018a7b16e"
supersedes: none
---
# Named owner, entrypoint and baseline paths fail closed when they are missing

## Question

`scripts/check-structure.mjs` and `scripts/check-storage-path.mjs` name owner files, application entrypoints and baseline keys. After a file move, a named path that no longer exists could leave the guard silent. How do the two deciding checks treat a named path that is not on disk?

## Options

- Leave the checks as they were and rely on a reviewer after each move. Rejected. A stale named path would keep the check green while the guarded file is gone.
- Rewrite the named paths only in the move commit, without changing the checks. Rejected. The next rename would repeat the same silent miss.
- Fail closed when a named owner, entrypoint or baseline path does not exist, and keep `--update` able to drop a vanished baseline key. Chosen.

## Criteria

Engineering Doctrine D-P11 and D-P13; `AGENTS.md` Q-7, P-12 and P-30.

## Choice

On the repository root, `scripts/check-structure.mjs` fails when a `PRIMITIVE_OWNERS` path, an `APP_ENTRYPOINTS` path, or a file named in `scripts/structure-baseline.json` does not exist. `scripts/check-storage-path.mjs` fails when a `RULES` owner path or a non-table baseline file path does not exist. `--update` still only shrinks a baseline, and it drops a vanished key. In fixture trees, the checks require owner and entrypoint paths only with `--check-named-paths` or `--check-owners`, as applicable. A stale baseline file path fails in every tree unless `--update` runs.

## Premises

1. The one-owner directory move rewrites paths that these two checks name, including `apps/nanocore/src/runtime/nanohost-effect-identity.ts` and `apps/nanocore/src/storage/app-database.ts`. Without a fail-closed existence check, a missed rewrite would leave the old guard looking at a path that is gone.
2. `docs/core/module-map.json` already fails when a `bridgeFiles` path does not exist. The two checks now apply the same existence rule to the paths they name themselves.
3. This change closes a gap in two checks that already block. It adds no new check under P-30 and claims no historical miss. In a planted test on the moved tree, restoring the old `runtime/nanohost-effect-identity.ts` path in `PRIMITIVE_OWNERS` made `scripts/check-structure.mjs` exit with status 1. The unit tests cover a missing owner, a missing entrypoint and a stale baseline path.

## Effects

- `scripts/check-structure.mjs` and `tests/check-structure.test.mjs`: named owner, entrypoint and baseline paths fail closed when missing.
- `scripts/check-storage-path.mjs` and `tests/check-storage-path.test.mjs`: named owner and baseline file paths fail closed when missing.

## Reasoning

A deciding check that names a file must notice when that file is gone. The existence test is cheap, it does not grow a baseline, and it makes the later directory move fail on a missed path rewrite instead of passing in silence.
