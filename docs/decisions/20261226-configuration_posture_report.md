---
status: Accepted
id: configuration_posture_report
date: "2026-12-26"
level: L1
decider: Primary of track T6 (416e6323) and format, refusal, and boundary seat (28e5fe96) for CLEAN-BASE-1222
ruling: "Approved design, thresholds, module boundaries, and finding wording for gh-662 on 2026-12-26"
discussion: "temp/conv-r0b/clean-base-1222/design-gh-662-posture-report-1225.md; review by 416e6323 and S-6/S-8/S-11 confirmation by 28e5fe96"
supersedes: none
---
# Add a live configuration posture report operation and daily Server Audit check

## Question

How should Core report the security settings an operator must review before granting access across listeners, sign-up, token lifetimes, Vault file modes, backup age, and release/configuration state, both on demand and once per UTC day in Server Audit, without duplicating owner checks, leaking host paths or secrets, or changing any settled operation or SQLite schema?

## Options

- Extend `diagnostics.app` (`settled`) with posture fields and let Diagnostics read SQLite tables and filesystem paths directly. Rejected. Changing a settled operation breaks existing contract stability without need, and letting Diagnostics query tables or files owned by auth, NanoHost, Vault, and backups violates `Q-3` and allows posture checks to drift from boot and restore validation.
- Add a new `server.jsonc` posture threshold schema and a dedicated SQLite table for daily report runs. Rejected. No present need requires configurable thresholds or a new durable table (`DA-3`, `Q-2`): Server Audit already indexes `(action, created_at, resource)` on `audit_events` for atomic per-UTC-day idempotency.
- Add a separate administrator-only `release-coupled` operation `diagnostics.security-posture` backed by narrow public summary readers on each owning module and a once-per-UTC-day Server Audit writer (`action: 'diagnostics.security-posture'`, `resource: 'security-posture:YYYY-MM-DD'`). Chosen.

## Criteria

Engineering Doctrine `D-P5`, `D-P6`, `D-P8`, and `D-P15`; `A-SEC-4` and `A-SEC-12`.

## Choice

1. **Separate `diagnostics.security-posture` operation.** `diagnostics.security-posture` is added as a non-mutating, deployment-administrator-only `release-coupled` operation (`exposure: { kind: 'independent', owner: 'diagnostics' }`) with strict secret-checked output (`SecurityPostureResponseSchema`). No settled operation changes, no SQLite migration is added, and no `docs/core/retained-format-register.json` entry is needed. Web presentation stays with `web-human-scopes-1219`.
2. **Owner-scoped observations without duplicated checks.** Each domain is observed through its owner's public entry off the Main thread: `CoreListeners.snapshot()` for live App and NanoHost listener bindings and TLS leaf `notAfter` (updated on TLS reload, required with no fallback guess); `readAuthSecurityPostureOffMain` and `summarizeNanoHostTokensPosture` in `auth/identity-storage.ts` for bootstrap, sign-up, session, and token lifetime counts (filtering out historical `run_subject_json` tokens in SQL via `listActiveNonRunOpenKitAccessTokenRecordsInTx`); `inspectVaultKeyFilePostureOffMain` in `vault/vault-posture.ts` reusing Vault's own `openValidatedEncryptedFileVaultKeyFile` validator in `vault/vault-key-file.ts` without opening key bytes; and `summarizeDataRootBackups` plus per-Workspace `inspectWorkspaceBackupPosture` calls in the storage backup owners reusing the exact manifest and SQLite baseline admission checks of boot and restore (`verifyExistingCoreBaseline` in `tmpdir()` and `readWorkspaceCopyDatabase`). Both backup inspectors walk newest-first and stop at the first admitted backup so older pre-reset backups never keep the report at `attention`, issue one file-worker call per Workspace sequentially so concurrent file work interleaves and shutdown stops between calls, and propagate disk or temp-directory errors so they report `backup_state_unknown` rather than an unreadable backup.
3. **Deterministic findings and reachability of `ok`.** Only states that weaken server protection, will soon break server connectivity, or hide one of those emit findings (`A-SEC-4`). Fixed thresholds are 14 days for listener TLS certificates and NanoHost transport tokens, total lifetime greater than 90 days for long-lived access and NanoHost tokens, 36 hours for active Workspace backups, and 7 days for data-root backups in the backup folder of this server. Expiring access tokens, an unconfigured Vault key file, a locked Vault, and `security.pauseAgentWork` are reported as facts rather than findings so a well-run server reaches `overall: 'ok'`. A pending listener or TLS restart emits only `listener_restart_pending` and suppresses `version_config_restart_pending`. Every failed or unreadable check fails closed as `unknown`, populates `unknownAreas` even when `overall` is `'attention'`, and never appears as `'ok'`.
4. **Once-per-UTC-day Server Audit report.** `createDailySecurityPostureReport` runs under the Diagnostics module lifecycle, checks whether `diagnostics.security-posture` has already succeeded for `security-posture:YYYY-MM-DD`, and records one redacted event (`actor: { kind: 'system', id: 'security-posture', responsibleUserId: null }`, `severity: 'info'` for `'ok'` and `'warning'` for `'attention'` or `'unknown'`) via `recordServerAuditEventOnceForResource` in a single `core.sqlite` transaction. The summary names the finding codes and any `unknownAreas` while excluding host paths, Workspace names, credentials, and emails (`A-SEC-12`).

## Premises

1. Every finding code recorded in Server Audit summaries keeps a stable meaning once introduced.
2. Operator-facing finding texts refer to Core (never NanoCore), end with an actionable step, say "in the backup folder of this server" for data-root backups, and point to `audit.server-list` and `workspace.backup-capture` without Workspace names for Workspace backups.
3. Unreadable or un-admitted backups (including older SQLite baselines refused by restore) must not count as fresh backups.

## Effects

- `packages/protocol/src/operations.ts`
- `packages/app-api-schemas/src/diagnostics.ts`
- `packages/app-api-schemas/src/diagnostics-operations.ts`
- `apps/nanocore/src/bootstrap/listeners.ts`
- `apps/nanocore/src/auth/identity-storage.ts`
- `apps/nanocore/src/auth/identity-tx.ts`
- `apps/nanocore/src/audit-events.ts`
- `apps/nanocore/src/vault/vault-key-file.ts`
- `apps/nanocore/src/vault/vault-posture.ts`
- `apps/nanocore/src/vault/vault-steps.ts`
- `apps/nanocore/src/storage/data-root-backup.ts`
- `apps/nanocore/src/storage/workspace-backup-shelf.ts`
- `apps/nanocore/src/storage/file-worker-protocol.ts`
- `apps/nanocore/src/storage/file-worker-client.ts`
- `apps/nanocore/src/storage/file-worker-entry.ts`
- `apps/nanocore/src/diagnostics/security-posture.ts`
- `apps/nanocore/src/diagnostics/daily-posture-report.ts`
- `apps/nanocore/src/diagnostics/diagnostics-operations.ts`
- `apps/nanocore/src/composition/core-module.ts`
- `apps/nanocore/src/composition/diagnostics.ts`
- `apps/nanocore/src/index.ts`
- `skills/openkit-operations.mjs`

## Reasoning

Keeping each domain's inspection inside its owning module and reusing exact boot, Vault, and restore validators guarantees that the posture report cannot claim `ok` where Core would refuse to unlock or restore (`Q-3`, `S-2`). Recording the daily check atomically in existing Server Audit storage delivers durable, restart-idempotent daily visibility confined to deployment administrators (`A-SEC-12`) with zero schema migrations (`DA-3`).
