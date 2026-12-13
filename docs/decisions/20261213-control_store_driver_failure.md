---
status: Accepted
id: control_store_driver_failure
date: "2026-12-13"
level: L1
decider: SUPERVISOR
ruling: SUP-CAUSE-CHAIN-SCOPE-1213
discussion: "G046 native Harness trigger and control-store driver failure classification"
supersedes: none
---
# Preserve driver failures across Harness refusal

## Question

How can Execution preserve a wrapped SQLite failure without duplicating the Database classifier?

## Options

- Inspect the outer error only. A Drizzle wrapper can lose the original code when converted into a domain refusal.
- Use one Database lookup before domain conversion and again when classifying a writer failure. Chosen.

## Criteria

The same SQLite failure must have the same classification across drivers. A domain refusal must keep its existing capacity facts. SQL diagnostics must not become a domain message.

## Choice

Database exposes one bounded cause lookup. Execution rethrows the original driver failure. Database alone maps it to a failure class.

## Premises

A driver wrapper can lack a code but retain a coded cause. A message-only refusal cannot recover that cause.

## Effects

- `docs/core/module-map.json`, Database.ports: add P77, the named export `controlStoreDriverFailure` in `apps/nanocore/src/storage/control-store.ts`.
- `docs/core/module-map.md`, Owners and Ports, Database row: list P77. Execution uses it in `refuseHarnessLifecycle`. No dependency direction or private-import allowance changes.

## Reasoning

The refusal guard must recognize driver failures before it discards their causes. Sharing the lookup keeps the guard and the classifier consistent without sharing reply mapping or parsing messages.
