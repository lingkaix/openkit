---
status: Accepted
id: two_kinds_of_credential_withdrawal
date: "2026-12-26"
level: L2
decider: "Engineer (ENG-CRED-WITHDRAW-1224, ENG-CRED-WITHDRAW-ANSWERS-1225), SUPERVISOR (SUP-CRED-WITHDRAW-Q1Q3-1224, SUP-CRED-RUNNING-MEMORY-1225, SUP-WITHDRAW-ANCHORS-1225, SUP-VAULT-CLEANROOM-M3-1225)"
ruling: "ENG-CRED-WITHDRAW-1224, ENG-CRED-WITHDRAW-ANSWERS-1225, SUP-CRED-WITHDRAW-Q1Q3-1224, SUP-CRED-RUNNING-MEMORY-1225, SUP-WITHDRAW-ANCHORS-1225, SUP-VAULT-CLEANROOM-M3-1225"
discussion: "CLEAN-BASE-1222 row credential-withdraw-modes-1224"
supersedes: withdrawn_credential_stops_its_worker
---

# Two kinds of credential withdrawal

## Question

When a person withdraws a stored secret or a grant while Workers are running, should every withdrawal stop those Workers, or should stopping Workers that already received a secret value be an explicit emergency act separate from ordinary withdrawal?

## Options

- Stop every Worker that received a file, environment value, or login on every withdrawal (`20261224-withdrawn_credential_stops_its_worker`). Rejected. A routine click or mistake interrupted running work depending on delivery mechanics the person did not choose at that moment, and stopping a Worker alone did not repair a suspected leak outside OpenKit.
- Add a `stopWorkers` flag on `vault.secret-revoke` and `vault.grant-revoke`. Rejected. Policy admission, Audit identity, and the human-session-only restriction belong to distinct operations rather than a flag that would let delegated tokens or agents stop other people's Workers.
- Empty a delivered secret file inside a running Sandbox without stopping it. Rejected. A process could already have read or copied the file, environment values cannot be cleared in place, and an unreachable Host would still require stopping the Sandbox.
- Separate ordinary withdrawal from emergency withdrawal, add a read-only preview that uses the same holder finder, disclose direct hand-out paths on grants, persist emergency stop wishes so Core continues stopping holders across Host outages and restarts, and audit deployment backups. Chosen.

## Criteria

Product Vision, Engineering Doctrine D-P13 and D-P15, and Core anchors A-VLT-13, A-VLT-21, A-VLT-22, A-VLT-30, A-VLT-31, A-SBX-29, A-SBX-46, and A-IDN-21.

## Choice

- **Closed path classification.** One function `handsOutSecretValue(path)` in `@openkit/app-api-schemas` decides whether a delivery path hands out the secret value itself: only `gateway-only` and `external-handle` keep the value inside OpenKit; every other path (`runtime-env`, `runtime-file`, `runtime-token`, and any future path) counts as handing out the value. Grants and grant requests on hand-out paths carry one uniform disclosure sentence.
- **Ordinary withdrawal.** `vault.secret-revoke`, `vault.grant-revoke`, `vault.grant-narrow`, `vault.grant-withdraw`, and Server MCP revocations block future use at once, close Gateway sessions, erase stored material for secret revocation (also for `unbound` references), and stop no Worker and no Sandbox. They return `keptByTurns` in the uniform holder shape `{ turns, hiddenCount, complete }` naming readable holder Turns, counting unreadable Threads, and stating when inspection was incomplete. `vault.secret-revoke` also reports `storedValueErased` and any known `providerRevocationUrl`.
- **Emergency withdrawal.** `vault.secret-emergency-revoke` (Workspace secret, human-session-only via `human_session_required` HTTP 403 for tokens), `vault.login-quarantine`, and `vault.binding-revoke` persist the revocation and an explicit durable stop wish (`vault_use_records.stop_requested_at`), stop every Sandbox whose Worker has or may have the value, wait up to 60 seconds for proof, and return HTTP 200 with `stoppedTurns` and `stillMayHave` in the uniform holder shape. HTTP 409 `credential_containment_unresolved` is retired. Core writes two Audit facts: the withdrawal itself in its transaction and `vault.holders-stopped` with holder counts (and no Thread names) once the wait ends or all holders are later proved stopped. Core keeps working from the durable stop wish on Host reconnect and after Core restarts until every holder stop is proved, and Workspace restore carries over live open stop wishes.
- **Preview.** `vault.withdrawal-preview` inspects an active or withdrawn Workspace secret or grant using the same holder finder (`findCredentialHolders`) and reports `workersWithValue`, `workersUsingThroughOpenKit`, `affectedAgentsAndTools`, `filesImpact`, and `providerRevocationUrl`.
- **Running memory and no undo.** A withdrawal is final in a running Core and across Workspace restores (A-VLT-30). Core may keep a withdrawn value only in memory until that running Worker ends and its files are checked once, and never stores it. Deployment backups created via `backup.create` write a Server Audit event (`backup.create`).

## Premises

1. Every Worker receiving a handed-out secret value runs in its own Sandbox (A-VLT-21), so stopping that Sandbox affects only that holder.
2. The Vault writes a `VaultUse` record before secret material leaves Core, so every running or starting holder can be found and marked with `stop_requested_at`.
3. OpenKit never revokes a user-entered secret at an external provider; it only links known provider revocation pages and leaves external revocation to the user until derived tokens add provider adapters.

## Effects

- `docs/core/vault.md`: updates `A-VLT-13`, `A-VLT-21`, and `A-VLT-22`, and adds `A-VLT-30` and `A-VLT-31`.
- `docs/core/sandbox.md`: updates `A-SBX-29` and `A-SBX-46`.
- `docs/core/runtime-model.md`: scopes direct-material Delete cleanup to emergency revocation.
- `@openkit/app-api-schemas` and `@openkit/protocol`: add `vault.secret-emergency-revoke`, `vault.withdrawal-preview`, `handsOutSecretValue`, `GRANT_VALUE_HANDOUT_DISCLOSURE`, and uniform `CredentialHoldersSchema`; update ordinary and emergency withdrawal response schemas and settled digests.
- `apps/nanocore`: adds `human_session_required` (HTTP 403) in `operation-admission.ts` for all human-session-only operations, extracts `findCredentialHolders`, separates ordinary vs emergency withdrawal, adds `vault.holders-stopped` and `backup.create` Audit events, adds `vault_use_records.stop_requested_at` with Workspace restore carryover and wish-driven `stopWorkersOf` continuation, and retires `409 credential_containment_unresolved`.
- `apps/web`: adds the withdrawal preview dialog with Rotate / Ordinary withdraw / Emergency withdraw choices, live remaining-holder refresh, file-closure and erasure notices, and grant value-handout disclosures.
- `apps/nanocore/src/vault/README.md`, `skills/openkit-ops/references/nanocore-data-root-config.en.md`, `skills/openkit-ops/references/nanocore-operations.en.md`, and `release-notes/v0.2.0-breaking-list.txt`: updated to match the two withdrawal modes.

## Reasoning

Ordinary withdrawal answers "stop giving this secret to new work without breaking healthy running Workers", while emergency withdrawal answers "this value may have leaked, stop every holder inside OpenKit and keep trying until proved." Returning HTTP 200 with a required `stillMayHave` list and durable `stop_requested_at` wishes prevents a 60-second stop timeout from misreporting a stored revocation as a failed request while keeping the containment status strictly truthful.
