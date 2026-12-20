---
status: Accepted
id: module_map_port_reconciliation
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MODULE-1220 prerequisite map reconciliation before U01 edits P70"
supersedes: none
---
# Reconcile Database port prose P62, P70, and P77 with module-map.json

## Question

How should the Database row in `docs/core/module-map.md` resolve its drift against `docs/core/module-map.json` for P62, P70, and P77 before subsequent sprint units extend P70?

## Options

- Renumber P70 and P77 in `docs/core/module-map.json` to match the older prose entries. Rejected because later accepted landings already placed `prepareVaultHomes` on P62, command-request receipt readers on P70, and `control-store-config.ts` exports on P77.
- Reconcile the stale Database row in `docs/core/module-map.md` to match the current accepted definitions in `docs/core/module-map.json` without renumbering ports or changing code. Chosen.

## Criteria

Engineering doctrine D-P6 and D-P12 require one unambiguous home for each fact and require normative prose to stay aligned with the machine-checked contract in `docs/core/module-map.json`.

## Choice

Update the Database row under Owners and Ports in `docs/core/module-map.md` so P62 includes `prepareVaultHomes` (with Entry `apps/nanocore/src/index.ts` narrowed to `apps/nanocore/src/storage/vault-homes.ts`), P70 names `apps/nanocore/src/storage/command-request-records.ts` and its current exports, and P77 names `apps/nanocore/src/storage/control-store-config.ts` and its current exports. Leave `docs/core/module-map.json`, port numbering, and runtime behavior unchanged.

## Premises

`docs/core/module-map.json` is the active machine-checked map enforced by `scripts/check-module-deps.mjs`, and `apps/nanocore/src/storage/vault-home-boot.ts` only re-exports `prepareVaultHomes` from `apps/nanocore/src/storage/vault-homes.ts`.

## Effects

- `docs/core/module-map.md`, Owners and Ports, Database row: reconcile P62 (`apps/nanocore/src/storage/vault-homes.ts`), P70 (`apps/nanocore/src/storage/command-request-records.ts`), and P77 (`apps/nanocore/src/storage/control-store-config.ts`) to match `docs/core/module-map.json`. No change to `docs/core/module-map.json`, production code, or tests.

## Reasoning

Reconciling the stale prose row first ensures subsequent changes to P70 operate on an unambiguous owner map without altering runtime behavior or introducing port-ID churn.
