---
status: Accepted
id: vault_claim_and_destinations
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-SIGNOFF-VAULT-CHANNEL-1225 and ENG-VAULT-TEXTS-YES-1226"
discussion: "Single-step Vault claim, one-commit endings, multi-field limits, exact destinations, and core-connection secrets, 2026-12-26"
supersedes: "legacy:docs/specs/20260703-vault_secret_injection.md (lines 95-105 and line 192 excluding Sandbox provider delivery)"
---

# Route Vault claims, holder endings, item limits, and connection secrets through vault_use_records

## Question

How does Core serialize Vault value claims against endings across owner databases, enforce multi-field item limits and exact destinations, supply connection program secrets, and replace separate injection plans and receipts with `vault_use_records`?

## Options

- Keep `vault_injection_plans` and `vault_injection_receipts` alongside `vault_use_records` as parallel cross-database records. Rejected because multi-step writes across Core and Workspace databases leave split states on crash or withdrawal and require secondary cross-database plan cascades.
- Clear `stop_requested_at` to `NULL` once a Worker stops and keep the partial index on `stop_requested_at IS NOT NULL`. Rejected because clearing the timestamp erases durable evidence that an emergency stop was requested for that holder.
- Allow tool-server grants without an exact origin or allow widening item limits without entering replacement values. Rejected because destination ambiguity allows redirecting credentials to unintended hosts and widening limits without replacing values grants wider access to secrets the caller did not supply.
- Route every value opening through one serialized `vault.claim` storage step writing `vault_use_records` in the owner database, preserve `stop_requested_at` alongside `holder_ended_at` with an updated partial index, enforce multi-field limits and exact origins, and serve connection programs through the same Vault claim and ending wake-up boundary. Chosen because every claim and ending shares one ordering on the single storage thread and `vault_use_records` holds the single source of truth for holders and delivery proof.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6, D-P8 and D-P15. Core anchors `A-VLT-2`, `A-VLT-3`, `A-VLT-9`, `A-VLT-10`, `A-VLT-32` and `A-VLT-33`.

## Choice

Every value-opening caller in Core claims a single declared field through one serialized storage operation (`vault.claim`) on the single storage thread, which reads Core state and any consuming Workspace snapshot, checks every active grant, item limit, field, destination and stop wish, writes the `vault_use_records` row with its holder and place, and returns the encrypted material for in-memory decryption. Endings commit in one transaction in the owner database and wake registered connection-program listeners before returning.

`vault_use_records` replaces `vault_injection_plans` and `vault_injection_receipts`. The four plan/receipt list operations (`vault.injection-plan-list`, `vault.injection-receipt-list`, `vault.server-mcp-injection-plan-list`, `vault.server-mcp-injection-receipt-list`) and the two export JSONL files (`vault-injection-plans.jsonl`, `vault-injection-receipts.jsonl`) are retired, and `vault.binding-deliver`, `vault.binding-replace`, and `vault.binding-revoke` key on `useId`. Proving a holder's end sets `holder_ended_at` and `holder_end_proof` while preserving `stop_requested_at`; migration `1798400000000` recreates `vault_use_records_open_stop_wish_idx` on `(launch_id) WHERE stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`. Workspace exports write `records/tables/vault_use_records.jsonl` without `holder_place_json` or `stop_requested_at` and mark open holders with `holder_end_proof = 'not-followed'`.

Items support multi-field values, independent `workersMayHold` and `peopleMaySee` limits, optional expiry, optional allowed destinations, and a pre-parse 512 KiB HTTP body limit on secret create and rotate routes. Narrowing limits is allowed without replacing values, widening requires replacing all fields, and replacing an expired item ends its grants and shares in the same transaction. Tool-server (`gateway-only`) grants require one exact HTTP(S) origin (excluding digest-fixed Server Connector grants), redirect responses fail, items with destination lists are refused on unchecked paths, and `core-connection` grants bind one connection of the same owner and its destination.

## Premises

1. A single storage worker thread executes all Core, Workspace and User database writes in order.
2. Pre-upgrade non-tool Worker uses have `holder_kind = NULL` and are backfilled to `holder_kind = 'unknown'` with Sandbox place facts before the first claim.
3. Retired `vault_injection_plans` and `vault_injection_receipts` tables remain dormant until a separately released drop migration.
4. Sandbox provider delivery rules in `legacy:docs/specs/20260703-vault_secret_injection.md` (lines 131-135 and the Sandbox provider portion of line 192) stay in force until their own successor lands.

## Effects

- `docs/core/vault.md` updates `A-VLT-2`, `A-VLT-3`, `A-VLT-4`, `A-VLT-5`, `A-VLT-9`, `A-VLT-10`, `A-VLT-12`, `A-VLT-13`, `A-VLT-14`, `A-VLT-15`, `A-VLT-16`, `A-VLT-20` and `A-VLT-22`, retires `A-VLT-11` and `A-VLT-27`, and adds `A-VLT-32` and `A-VLT-33`.
- `apps/nanocore/drizzle/{core,workspace}/0005_vault_use_open_stop_wish_idx.sql` and `apps/nanocore/drizzle/user/0004_vault_use_open_stop_wish_idx.sql` (`when: 1798400000000`) recreate `vault_use_records_open_stop_wish_idx` with `WHERE stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`.
- `docs/core/retained-format-register.json` updates the Vault metadata/use, Vault grants, and native migration journal entries.
- `packages/protocol/src/operations.ts`, `packages/app-api-schemas/`, `scripts/operation-stability.json`, `release-notes/v0.2.0-breaking-list.txt`, `apps/nanocore/openapi/app-api.openapi.json`, and `skills/openkit-ops/scripts/openkit` retire the four plan/receipt list operations, move binding operations to `useId`, and add multi-field, limit, exact destination, and `core-connection` fields.
- `apps/nanocore/src/vault/` and all seven value-opening callers route through `claimVaultValue`, `vault-endings.ts`, `connection-secrets.ts`, and `vault_use_records`, deleting `vault-use-audited-backend.ts`.

## Reasoning

Replacing three cooperating records across two databases with one owner-scoped `vault_use_records` row removes cross-database race windows between claims and endings, lets emergency stop wishes stay auditable alongside proved holder endings, and provides one uniform mechanism for Workers, model providers, tool servers, and Core connection programs.
