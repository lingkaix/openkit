---
status: Accepted
id: main_sync_api_site_identity
date: "2026-12-21"
level: L1
decider: SUPERVISOR
ruling: SUP-SWE2-TRIAL-1221, DEBT-066
discussion: "debt-register DEBT-066 and brief-swe2-test-infra-1221, 2026-12-21"
supersedes: m3_main_database_fences (only the exact-call identity of Main synchronous API sites; the handle/query kinds, owner and operation identity, and ATTACH DATABASE fence remain in force)
---

# Main Synchronous API Sites Use Operation Identity

## Question

How should the shrink-only Main synchronous API census identify an existing call so that it still blocks new synchronous work on Main but does not fail a harmless argument or formatting edit inside an existing call?

## Options

1. Keep hashing the entire printed call expression. Rejected: changing only an argument inside an existing synchronous call spends a new allowance even though the census has no new synchronous API use to retire.
2. Count only file and API kind. Rejected: a use moved from one operation to another would keep the same identity, losing the owner boundary that review uses to shrink the debt locally.
3. Key a site by owning module, file, enclosing operation and API kind, and count repeated occurrences of that kind in the operation. Chosen.

## Criteria

Engineering doctrine D-P11 and D-P13 require a mechanical check whose failure names the defect it guards. AGENTS.md Q-7 keeps the ratchet shrink-only and sends loosening to independent review. DEBT-066 records the exact-expression false positive as test-infrastructure debt.

## Choice

`scripts/validate-main-sync-apis.mjs` no longer hashes the printed call expression. A site key is the runtime file, API kind, and a digest of the owning module plus enclosing operation. Repeated uses of the same API kind in that operation increase the count under one key; a use added, moved to another operation, or moved to another file fails, while an argument or formatting edit inside an existing call does not. `scripts/main-sync-api-allowlist.json` schema version 2 carries the migrated inventory. The allowance remains debt and remains shrink-only.

## Premises

A-1. The migration changed only key granularity: the pre-migration census had 1,948 keys and 2,000 retained uses; the schema-version-2 census of the same tree has 1,572 keys and the same 2,000 retained uses.

A-2. The ratchet's bounded AST limitations documented in `scripts/README.md` remain unchanged.

A-3. The count model has two accepted blind spots, and reviewers must know them. First, offsetting same-kind replacements inside one enclosing operation are invisible: removing one `readFileSync` call and adding another in the same operation leaves the count unchanged, so the census reports no difference even though the call is new. Second, the operation boundary is syntactic, not behavioral: sibling anonymous callbacks nested in one named function share that function as their enclosing operation, so a call moved between a `map` callback and a `filter` callback in the same function keeps its key. A move across a named function, method, class field or file boundary still fails. The ratchet bounds the quantity and placement of Main synchronous work; it does not prove that an unchanged count means unchanged code, and review rather than the census guards that semantic.

## Effects

- `scripts/validate-main-sync-apis.mjs`: site identity excludes call arguments and formatting; allowance schema version 2 is required.
- `scripts/main-sync-api-allowlist.json`: schema-version-2 inventory with operation-granularity keys and unchanged total use count.
- `scripts/README.md`: Main synchronous API ratchet identity and shrink semantics.
- `tests/main-sync-api-ratchet.test.mjs`: regression coverage for argument edits, duplicate counts, runtime-graph identity and shrink-only behavior.
- `docs/decisions/20261211-m3_main_database_fences.md`: its exact-call requirement for Main-site keys is superseded; its Main handle/query fence is unchanged. `docs/decisions/20261211-m3_database_handle_ratchet.md` keeps exact-call identity in the separate storage-access census unchanged.

## Reasoning

The ratchet's product risk is additional synchronous work on Main, not the value passed to an already-inventoried synchronous call. Operation plus API kind is the smallest identity that preserves count, owner and placement sensitivity without making every harmless edit look like new debt. The unchanged total of 2,000 uses shows that the migration did not remove any measured use; it only stopped splitting one logical operation allowance by incidental call text.
