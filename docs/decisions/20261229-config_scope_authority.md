---
status: Accepted
id: config_scope_authority
date: "2026-12-29"
level: L1
decider: LINE-M
ruling: "CONNECT-HUB 4b44cc2e, LINE-M GO 4b44cc2e (core-write-1213.md:3189)"
discussion: "brief-config-scope-authority-1229.md"
supersedes: none
---

# Unify standing configuration scope authorization across admission and ordered publication

## Question

How should public admission and ordered SQLite publication authorize scope-addressed standing configuration operations (`config.read`, `config.list`, `config.list-revisions`, `config.validate`, and `config.apply`) so an owning User can manage their own `user.preferences/default` and an active configuring Workspace member can manage `workspace.settings/default` under current Policy without introducing a handler bypass, widening `workspace.read`, leaking absent targets, or relaxing technical-administration boundaries?

## Options

Leaving all eight `config.*` operations on `scope: { kind: 'server' }` blocks owning Users and non-administrator Workspace members at public admission with `403 deployment_admin_required`, while keeping `authorizeConfigScope` in `config-operation-implementations.ts` maintains a divergent second permission table that grants `workspace.read` on non-mutating Workspace config operations, skips Server Policy on own User preferences, and fails to restrict non-administrator `config.list` items or technical Workspace kinds. Adding ad-hoc special cases in admission or handlers without unifying `config-publication-authority.ts` would either leave `applyTextUser` / `applyTextWorkspace` failing on `apiTarget = { kind: 'server' }` or split admission from committing transaction authority.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P11, and D-P15; Core anchors A-POL-36, A-POL-37, A-POL-38, A-POL-60, A-POL-63, A-IDN-31, and A-CON-3; rules DA-1, P-12, S-1, S-2, and V-5.

## Choice

Add closed scope `{ kind: 'config-scope' }` in `@openkit/protocol/operations` and apply `scope: { kind: 'config-scope' }` with `target: { kind: 'configured-runtime-target' }` to `config.read`, `config.list`, `config.list-revisions`, `config.validate`, and `config.apply` (while keeping `config.export`, `config.bundle-export`, `config.bundle-apply`, and `runtime.tls-renew` on `scope: { kind: 'server' }`). Establish one shared owner in `apps/nanocore/src/policy/config-scope-authority.ts` (`resolveConfigScopeAuthority` and `evaluateConfigScopeAuthority`), delete the superseded `authorizeConfigScope` table in `config-operation-implementations.ts`, and invoke the same owner from both public operation admission (`apps/nanocore/src/operation-admission.ts`) and ordered storage publication (`apps/nanocore/src/policy/config-publication-authority.ts`).

## Premises

An active User on shipped defaults may read, list, validate, and apply their own `user.preferences/default` through their own session subject to current Server Policy restrictions; no caller including a deployment administrator may write another User's preferences. An active Workspace member holding `workspace.configure` (never `workspace.read` alone) may read, list, validate, and apply `workspace.settings/default` for that Workspace; non-administrator `config.list` results are filtered strictly to the permitted `(kind, instanceId)` slice so unfiltered Workspace listing never discloses `workspace.data-sources` or `policy`. Every other scope, kind, non-default instance, export, and bundle remains restricted to deployment administrators.

## Effects

- `packages/protocol/src/operations.ts` and `packages/app-api-schemas/src/config-operations.ts` add `OperationScope` variant `{ kind: 'config-scope' }` and declare `config.read`, `config.list`, `config.list-revisions`, `config.validate`, and `config.apply` as `scope: { kind: 'config-scope' }` and `target: { kind: 'configured-runtime-target' }`, keeping `credentials: ['local-user', 'user-session', 'deployment-administrator']` unchanged and keeping `config.export`, `config.bundle-export`, `config.bundle-apply`, and `runtime.tls-renew` on `scope: { kind: 'server' }`.
- `apps/nanocore/src/policy/config-scope-authority.ts` owns the native-worker-safe single target and Policy-right derivation rule (`resolveConfigScopeAuthority`, with zero `@openkit/app-api-schemas` imports) across all eight `config.*` operations, preserving both technical administrator eligibility (`requireServerAdmin`) and actual target authority (`workspace.configure` on Workspace writes and bundles, `workspace.read` on Workspace reads, exports, and bundle previews, plus `workspace.read` alongside `workspace.configure` on non-mutating `workspace.settings/default` reads). Shared by `apps/nanocore/src/operation-admission.ts` (`evaluateConfigScopeAuthority`, `admitConfigOperation`, `resolveWorkspace`, `selectAuthority`, `admitScope`, `callableOperations`, and `permitsCaller` supply-ceiling inputs including bundle `manifest`) and `apps/nanocore/src/policy/config-publication-authority.ts` (evaluating server administrator entry when required and the actual target decision once at authorize, `beforeCommit`, and replay, recording `workspace.configure` on Workspace publications including bundles and technical Workspace writes while fixing self User target `{ kind: 'user' }`). `apps/nanocore/src/policy/default-policy.ts` and `apps/nanocore/src/storage-operations/config.ts` enforce the existing human identity class for `subscription` and administrator supply class for `supply.catalog` across single apply, bundle apply (Server and Workspace), member checks, `beforeCommit`, and replay (including previously committed bundle member keys).
- `apps/nanocore/src/config/config-operation-implementations.ts` deletes `authorizeConfigScope`, consumes admission-owned `context.configAuthority` (with fail-closed evaluation through the same owner for direct non-admission callers), and enforces `nonAdminListFilter` on `config.list`.
- `apps/nanocore/src/policy/configuration.ts` registers `config-scope` container mappings in `POLICY_OPERATION_CONTAINERS` (`api.call` on `server`/`user`/`workspace`, `workspace.configure` on `workspace`), `apps/web/src/app/operation-dispositions.ts` records the five newly ordinary-user-callable `config.*` operations, and generated companions `apps/nanocore/openapi/app-api.openapi.json`, `skills/openkit-ops/scripts/openkit`, and `docs/INDEX.md` are regenerated.

## Reasoning

Moving exact scope and kind classification into one Policy owner shared by public admission and ordered SQLite publication closes both the owning-User `403 deployment_admin_required` regression and the Workspace configuring-member gap without duplicating authorization logic, exposing absent targets, widening `workspace.read`, or granting technical administration through Workspace scope selection.
