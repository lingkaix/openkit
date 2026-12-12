---
status: Accepted
id: vault_reader_admission
date: "2026-12-12"
level: L1
decider: SUPERVISOR
ruling: SUP-CENSUS-PORT-1212
discussion: "Vault census bound and Q-7 port review"
supersedes: none
---
# Admit Vault readers before serving requests

## Question

How can Main resolve an ID or list records across independent homes without reopening all tenant databases on each request?

## Options

- Keep 32 readers and rely on ID hints. A miss or complete list at 256 homes evicts the whole working set on every pass.
- Store a persistent location table. It needs coordination on each tenant write and still cannot prove that a grant or its material is current.
- Keep a descriptor-limited set of admitted readers, bind prepared statements to their connections and read current rows.

## Criteria

At 256 homes, the request-path target is p99 ≤20 ms and p99.9 ≤50 ms. A failed home cannot deny an independent hit, prove absence or authorize an effect. A cold inventory must not monopolize Main after readiness.

## Choice

Database prepares the reader pool in yielding batches during the storage boot gate. P70 has one public export, `prepareVaultHomes`, in `apps/nanocore/src/storage/vault-home-boot.ts`. The only directional exception is Entry `apps/nanocore/src/index.ts` → that Database file and export. Entry supplies the existing lifecycle gate and maps unresolved, incomplete Main reads to `vault_storage_unavailable` (503). It releases readers on shutdown, not when switching Core from the migration writer to its serving reader.

## Premises

A scoped database can be absent before first User publication. A previously admitted file can disappear or be replaced. The selected Workspace generation and the grant's reference origin remain authoritative. Only the deciding home can supply a current row. The process shares its descriptor limit with Worker storage, sockets and ordinary Workspace operations.

## Effects

Main retains at most 256 connections. With a known soft limit it reserves 384 descriptors beyond those already open and budgets five descriptors per reader, including deferred closes. Without a limit it retains the previous cap of 32. Overflow uses transient readers, not truncated results. The current storage readiness reasons and a warning report homes and pool size without identifying users. The Worker cap is unchanged.

A complete miss returns no record. An unresolved search with a skipped home or an incomplete inventory is unavailable. A linked grant still needs a matching live reference origin; a list may reuse the already selected readers for that call. No negative cache, new persistent records, authority copy or module baseline allowance is introduced.

## Reasoning

The 256-home probe took about 290 ms to open readers on a cold pass. Moving this work before readiness is necessary even when later passes meet the budget. Entry owns the serving transition, not a second Vault wrapper. Connection reuse saves opens and statement compilation without introducing a second source of truth.
