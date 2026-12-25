---
status: Accepted
id: retire_unused_discord_modules
date: "2026-12-25"
level: L1
decider: Format committee (track T4 primary and independent format reviewer)
ruling: "SUP-DISCORD-UNWIRED-1225; format committee verdict APPROVE on retiring four never-used Discord modules and their retained-format entries"
discussion: "Track T4 unit discord-unwired-formats-1225"
supersedes: none
---
# Retire four never-used Discord modules and their retained-format entries

## Question

Four Discord modules (`discord-guild-gateway.ts`, `discord-group-mention.ts`, `discord-publication-intent.ts` and `discord-published-fact.ts`) and their helper (`discord-instant.ts`) have zero production callers across every release tag from v0.1.1-rc.1 to v0.2.0-rc.7 and `main`, yet two entries in `docs/core/retained-format-register.json` reserve stored shapes for them and `A-COM-6` in `docs/core/communication.md` cites one of their tests. Should these modules and their register entries stay before the v0.2.0 format freeze?

## Options

- Keep the four modules and register entries until a later connector sprint wires them. Rejected. Keeping dead code and speculative stored formats adds maintenance cost and locks unused shapes across the format freeze without any retained data to protect.
- Retire the four modules, their orphaned helper, their three test files, their two register entries, and replace the deleted test citation on `A-COM-6` with the live Discord contract test. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6 and D-P11; `AGENTS.md` DA-1, Q-2 and P-12.

## Choice

Delete `apps/nanocore/src/channels/discord-guild-gateway.ts`, `apps/nanocore/src/channels/discord-group-mention.ts`, `apps/nanocore/src/channels/discord-publication-intent.ts`, `apps/nanocore/src/channels/discord-instant.ts`, `apps/nanocore/src/knowledge/discord-published-fact.ts` and their three test files. Delete the register entries "Discord Reports guild mention receipts" and "Discord group publication intent" from `docs/core/retained-format-register.json`, while keeping the live DM pairing and receipt family "Discord bindings, pairing, disclosures and inbound receipts". Update `A-COM-6` in `docs/core/communication.md` to name `apps/nanocore/src/contract/discord-speaks-only-for-its-paired-person.test.ts` case "has no effect unless Discord signed exactly this text for this application just now" beside `apps/nanocore/src/storage/discord-storage.test.ts`. No promise text of `A-COM-6` changes, and no deployment requires data conversion.

## Premises

1. Across every release tag and `main`, no production code called these four modules, so zero deployments hold stored `guild-mention` receipts or `channel.publish` Pending Request intents.
2. Live Discord DM interactions remain guarded by `apps/nanocore/src/storage/discord-storage.test.ts` and `apps/nanocore/src/contract/discord-speaks-only-for-its-paired-person.test.ts`.

## Effects

- `docs/core/retained-format-register.json`: delete the entries "Discord Reports guild mention receipts" and "Discord group publication intent".
- `docs/core/communication.md`, `A-COM-6`: replace the deleted `apps/nanocore/src/channels/discord-guild-gateway.test.ts` enforcer citation with `apps/nanocore/src/contract/discord-speaks-only-for-its-paired-person.test.ts` case "has no effect unless Discord signed exactly this text for this application just now".

## Reasoning

Unused code must not hold a retained-format obligation when no stored data exists. Deleting the speculative formats now keeps the retained-format register truthful before the v0.2.0 freeze and lets future channel work design from its own accepted contract.
