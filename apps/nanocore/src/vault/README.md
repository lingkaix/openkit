# Vault

This directory owns encrypted values in the databases of their owners, unlock state, non-secret reference and grant records, audited material resolution, Vault use evidence, and Vault operation implementations.

A quarantined Login is visible in the list of Logins and in the Audit of its person. Core sends no notification about it.

The provider key operation compares the required `expectedSecretRef` with the authored provider before reserving a write. It uses that same reference for creation or rotation. A mismatch returns HTTP 409 with `provider_api_key_reference_changed` and leaves both items unchanged. A matching null still requires the administrator to configure a supported Vault reference first.

A provider key save and removal reserve the same reference until the write or file removal ends. Core checks the Server record and its value together. Only a confirmed absence of both lets removal skip withdrawal. An interrupted removal can withdraw an already revoked key again.

## Boundaries

- A grant for program replacement names its program, release, connection, verified account and human author. It cannot deliver a credential through an ordinary claim. Issuance and replay refuse without proof of the current association in the ordered Vault decision. A holder can still rotate the whole item through the existing operation.

- `../storage/schema/` owns Vault table definitions and migrations.

- `../providers/vault-credential-resolver.ts` owns provider credential projection from Vault references.

- `../bootstrap/vault.ts` owns the boot-time Vault readiness projection.

- `@openkit/app-api-schemas` owns public Vault request and response schemas.

- `vault-port.ts` exposes `inspectServerConnectorGrant` and `inspectServerConnectorGrantInTx` for a single Core snapshot of the grant, target, destination, item limits and material version. This metadata check does not reserve a credential. Recheck the selected grant and pass its original `secretVersion` as `expectedVersion` to the claim.

- Server credential replacement compares the reviewed version and ends unconfirmed HTTP OpenAPI grants in the material transaction. A recovered lost answer can prove the new version without proving the set of grants ended. The existing expired-item rule still ends all grants.

- Secret material must remain inside backend-private values and must never enter logs, diagnostics, durable evidence, or public responses.

- VaultGrant metadata requires immutable `issuance: target | imported-history`. Normal issuance writes `target`. `makeVaultHistoryInert` (`vault-portable.ts`) writes `imported-history` into the portable copy of a Workspace, including when the source record claims `target`; no other path writes it. Canonical readers refuse missing or unknown provenance, and duplicate issuance cannot upgrade imported history. Vault claims, Worker MCP and AEP preparation require target issuance before effects and retain each consuming owner's current-authority predicate. Reference rebind, restart and re-export do not promote a historical grant. Entity IDs use the shared Protocol allocator; their shape grants no authority.

## Retrying a creation

Pass the original caller request ID to the same command. `vault-creation.ts` coordinates overlapping attempts. `vault-storage.ts` commits the creation receipt and result in the same owner transaction. The receipt checks only non-secret inputs. `matchesCreation` compares all supplied values privately against the active first version. A later version cannot answer for the original. A conflict or an uncertain outcome is not permission to create a replacement.

The owner writes `creation_request_json` with each new public Server, Workspace or User reference, Workspace grant and User share. See the Vault reference metadata, Vault grants and Vault shares entries of the [retained format register](../../../../docs/core/retained-format-register.json). A same-deployment restore preserves the two non-secret facts on the surviving record. A portable copy omits them. The reader does not reconstruct an earlier request from Audit. Missing required live receipts and contradictory evidence require inspection. After normal expiry, a proved completed request with unprovable equality conflicts.

A Workspace grant uses the same grant command owner as a Server grant. Only the grant command needs the extra Core and named User views to check a shared item. A personal share uses the User receipt and the current membership view. A repeat cannot grant fresh consent. See `../storage/vault-create-replay.contract.test.ts` and `../contract/worker-connector-delivery.test.ts`.

## Retrying a Server MCP rotation

Use the original request ID and reviewed version. The Server command checks current authority and looks up the original transition before fresh connector checks. Only the unlocked Vault compares submitted fields with the original version. A verified repeat returns current metadata with unknown original grant endings. A new stale request returns the current version with no endings. Investigate an uncertain outcome before acting again.

The stopped upgrade requires known writer provenance, reconciled outstanding requests and a verified backup. Stop earlier clients and use fresh review and new IDs after cutover. Exclude any interval that accepted the versioned request without recording transitions. Keep both histories stopped if ancestry, writer exclusion, authorization or a live receipt cannot be established. Use a matching prior build and backup for rollback only after reconciling later writes. Never apply an older restore tool to a newer replaced root.

The stopped restore owner passes one instant to `assertServerRotationHistory`, `readServerRotationSource` and `reconcileServerRotations`. The source is private to one process and one comparison. The receipt owner verifies and transfers the original still-live rows inside the staged transaction. Call `endRestoredGrants` separately in each authorized staged store. These Vault operations do not establish common ancestry or authorize publication.

For a whole deployment, [the stopped restore](../workspace/data-root-restore-vault.ts) compares the verified backup with each readable owner before publication. It preserves withdrawals, rotations, use history and earlier places, ends grants and shares, and excludes earlier Host epochs. For Server MCP rotations, establish common lineage, writer provenance and exclusive custody before restore. The comparison checks compatible histories and original live receipts. Neither the deployment ID nor a `backup.create` Audit proves ancestry.

After a whole restore, an administrator checks `vault.restore-status` for the restore ID, owners that could not be compared, provider destinations, account references and earlier places. Use `vault.restore-confirm` with that ID before using provider credentials or showing values. Confirmation does not reauthorize tools or prove that a holder stopped. A signed-in administrator can use `vault.restore-declare-place` with the restore and place IDs when the earlier place no longer runs. See [restore review](restore-operations.ts) and [the owner records](restore-history.ts).

## How a Change Is Decided

The transaction in `vault-storage.ts` changes the reference and its encrypted value together. A refused commit leaves the previous version usable. After a lost answer Core reads what was committed. An unreadable result stays unknown. No publication follows a commit.

- [Grant use](grant-use.ts) checks the grant, item and current material at the time of use. Inspection reads the same validity metadata without loading the encrypted value. The earliest required field deadline and the session hard limit determine when an interactive login ends. Optional field deadlines do not end the login. [Material rows](vault-value-rows.ts) keep its fields and original start with the selected version through recovery. The item limit still applies when the session has a later end. At either end the credential stops working. For a definite rejection, `invalidateSession` matches the successful Gateway delivery to the exact grant, call, use and material version in the item owner’s transaction. Only the first end is recorded. It survives a restore that selects that version. A later version is left alone.
- `vault-material.ts` binds each value to the identity and version that the requesting owner supplies. The provider and slot of a subscription account are private parts of that identity. The record retains them after withdrawal.
- A Workspace restore keeps the latest known items and use records and ends every grant. If the replaced Vault was unreadable, the report names the backup start and the restore to confirm with `workspace.restore-confirm`. Entering a value for an unbound reference creates a new item with its own ID and no grants.
- A withdrawal deletes the row even while locked. A complete checkpoint started after the commit and a check for remaining live copies decide `storedValueErased`. Repeat the withdrawal if a reader still holds the log open. A backup has its own lifetime.
- An interrupted operation can lack a separate Audit event. If a provider invalidated a previous credential before a refused refresh commit, the person signs in again.

## File Map

- `vault-backend.ts` defines the Vault operations. `vault-unlock-state.ts` owns the key and serializes changes and unlocks. A lock invalidates earlier handles.
- `vault-database.ts` verifies the deployment key and checks erasure after withdrawal.
- `vault-references.ts` and `vault-grants.ts` own non-secret durable Vault records.
- `server-mcp-authority.ts` binds a Server connector grant to the confirmed catalog version and connection. For HTTP OpenAPI, `connectorCapability` includes the endpoint, account, connection ID and values, Workspace list, header and one audience. The Gateway checks that target again at use.
- `vault-claim.ts` owns `claimVaultValue` (the single serialized claim step across all value-opening sites) and delivery proof recording. `vault-stop-wishes.ts` uses Execution proof to settle Worker ends through `vault-storage.ts` after release or restart.
- `destination.ts` owns item destination normalization, tool-server origin validation (`A-VLT-33`), and field/destination grant checks.
- `program-place.ts` owns Worker and Core program holder places and known holder-end proof codecs.
- `connection-secrets.ts` owns the internal `core-connection` port for channel connection programs and `vault-endings.ts` owns awaited ending wake-ups.
- `vault-steps.ts` gives the file worker the key source and a check for Workspace restore copies.

- `recorded-vault-change.ts` is the one place that decides how a change of the Vault ended (`succeeded`, `failed` or `unknown`) and writes its one Audit event. The steps below it only return or throw. A record that is written in the same transaction as its change stays there: the narrowing of a grant and the changes of Server MCP secrets and grants. The grant of a shared Login has its record there too, and only a failure or an unknown end is written to the Audit of the person. The creation and the rotation of a Server MCP secret use both, under one Audit id: the transaction holds the record of a change that is made, and a failure gets its record afterwards.

- `ended-credential-uses.ts` is the one step for a change that takes a credential, or its earlier material, out of use: it closes the open uses before anybody gets an answer, also when nobody knows whether the change is stored. A step that fails too stays visible beside the lost answer. Every Server MCP rotation, revocation and narrowing passes it through `changeCredential` in `server-mcp-vault-operations.ts`, which always closes the shared sessions, and so does the removal of a subscription account. Ordinary Workspace withdrawals pass through `withdrawOrdinary` and emergency withdrawals pass through `withdrawEmergency`.

- `vault-port.ts` is the native-worker-safe Vault public port (`evaluateVaultAccess` for P9 through `evaluatePolicyKernel`, plus `projectWorkspaceVaultRestoreReset` and `projectWholeDeploymentVaultRestoreReset` re-exported from `vault-restore-merge.ts`). `credential-holders.ts` owns the Main-side holder finder `findCredentialHolders` and redacted M4/M5 release-input projection `inspectVaultHolderReleaseInput` shared by `vault.withdrawal-preview`, ordinary withdrawal, and emergency withdrawal, using the recorded holder kind and filtering visible holder Turns by viewer Thread access.


- A change runs under `asFileWriter`, so it waits while a copy of the whole deployment is made. The copy holds all of a change or nothing of it, and a read does not wait for it.

- `knownSecrets()` is the one answer to whether a secret of the Server can be used, for everything that cannot wait: the diagnostics, the supply of the Gateway, a start of a Turn and the change of the credential of a provider. For each active reference it holds what the same check as a use said of the stored version. Core checks again after each unlock and each change, and before it answers a diagnostic. It permits nothing and repairs nothing: each use is decided for itself.

- `workspace-vault-policy.ts` lets the saved Policy of a Workspace decide about one effect on its Vault, right before the effect: for a person who issues a grant, replaces a file or takes a secret back from one Worker, and for a Worker each time that a secret is opened for it (`vault.binding-deliver`).
- `credential-helper-use.ts` reads a stored credential in the form of one credential program, or signs for the SSH agent. It decides nothing and records nothing.
- `worker-secret-bindings.ts` decides and records what a person asks about one secret of one Worker, keyed by `useId` on `vault_use_records`. A replacement gives a file its current version; Execution makes the change (`../runtime/worker-secrets.ts`) and proves it. A revocation takes a secret that the Worker got at its start back from that one Worker: it passes through `withdrawEmergency` like every other emergency withdrawal, marks a durable stop wish (`stop_requested_at`) on that use in its owner database, stops the Worker, and keeps the grant. `vault.binding-deliver` only reads the delivery proof of a file, because the start of a Worker is the one place that delivers.

- `vault-admin-audit-events.ts` and `vault-operation-implementations.ts` own administrative audit projection and App API behavior.

## Runtime Lifecycle

- The Vault verifies the master key against its check in Core and any remaining legacy header. Core records its check before the first value, even on an empty deployment.

- `vault-key-file.ts` accepts only an absolute regular non-symlink file owned by the process user with exact `0600` mode and exactly 32 raw bytes, using one bounded no-follow descriptor read.

- The unlock state owns one mutable key buffer. Failed replacement, lock, orderly shutdown, and exit cleanup zero owned material; key-file and operation callers zero their temporary buffers in `finally`.

- Earlier Vault handles fail locked after state replacement or lock, so a cleared key cannot be reused to write new material.

## Personal items and shares

An active member maintains Workspace items through `vault.write`. The creator can withdraw an item while a member. The owner and deployment administrators can also withdraw items whose creator is unknown. Another User’s Vault admits an administrator only for inspection and withdrawal.

`vault-claim.ts` shows all fields of one permitted item after a human confirms the act in a signed-in session. The claim records one use and its Audit before opening the fields. The operation returns the values only in the uncached response. Withdrawal previews and results report `shownToPerson` for a successful display. The person is never counted as a Worker or program.

`vault-storage.ts` stores consent in the User database. A Workspace grant names the share, including when the item is a Codex Login. A role change keeps the membership ID. A new membership or consent gets a new ID. The User can take a share back without opening the Workspace. The holder inspection then reports any incomplete evidence.

## Withdrawal

Credential withdrawal has two modes (A-VLT-13), both sharing `findCredentialHolders` in `credential-holders.ts` and the closed path classifier `handsOutSecretValue` in `@openkit/app-api-schemas`:

- **Ordinary withdrawal** (`withdrawOrdinary` in `vault-operation-implementations.ts`) covers `vault.secret-revoke`, `vault.grant-revoke`, `vault.grant-narrow`, `vault.grant-withdraw`, and Server MCP revocations. It blocks future resolution at once, closes Gateway sessions, erases stored material when revoking a secret (including `unbound` references), and stops no Worker and no Sandbox. The answer returns `keptByTurns` (`{ turns, hiddenCount, complete }`) naming visible Turns whose Worker already has the value, counting unreadable Threads, and marking `complete: false` if inspection was incomplete. `vault.grant-withdraw` ends the Login owner’s share and reports the remaining holders of that share. `vault.secret-revoke` also reports `storedValueErased` and any known `providerRevocationUrl`.
- **Emergency withdrawal** (`withdrawEmergency`) covers `vault.secret-emergency-revoke` (for a signed-in person or an administrator Token with the operations delegation; another Token whose person has the right gets `403 human_session_required`, and everybody else the ordinary refusal), `vault.login-quarantine`, and `vault.binding-revoke`. It commits the revocation and durable stop wishes (`vault_use_records.stop_requested_at`), closes Gateway sessions, stops every Sandbox whose Worker has or may have the value, waits up to 60 seconds for stop proof, and returns HTTP 200 with `stoppedTurns` and `stillMayHave` (`{ turns, hiddenCount, complete }`). It records a second Audit fact (`vault.holders-stopped`) with holder counts and no Thread names, and Core continues stopping any open `stop_requested_at` holders on Host reconnect and across restarts until every stop is proved. A missing storage step after the revocation fails with `409 recovery_required`.
- **Preview** (`vault.withdrawal-preview`) reads `findCredentialHolders`, affected Workspace Agents and MCP servers, and uncollected file impact before or after withdrawal so callers can inspect remaining holders until empty. An expiry alone stops no Worker. `../runtime/withdrawn-credentials.contract.test.ts` holds the behavior.

Core checks the Worker launch and the original Sandbox against the stop records of the Host. A later Epoch must belong to the same receipt store. A release because an administrator fenced the Host leaves the use open. Vault keeps the end unknown and reports no success from that release. Vault keeps the stop request when it records the end. If the last end calls for a follow-up Audit event in the same database, Vault saves both in one transaction. An ordinary end creates no withdrawal event. The measured answer and the later result use the same check. A binding names one use. A whole withdrawal names the reference and includes program holders. A new quarantine after release has its own result. If Core restarts and the records cannot distinguish a repeat from a new quarantine, a complete repeat records what Core can confirm now. This result names no earlier decision. For a binding on a personal secret, the Workspace keeps the measured answer and the User database keeps any later result. A repeat checks both before it records success.

## Requested Grants

`vault-grant-requests.ts` lets a person or a Worker ask for a grant. The approval gives no right yet: `vault.grant-issue` then issues exactly one grant with the approved terms. The approval and the issue each check the reviewer, the person who asked, the Thread, the terms and the secret again, and refuse when one of them does not hold any more. The person who asked and the person who approves can be two persons: each check uses the rights and the credential of the person that it is about, and the Audit event of the grant names the person who asked, the one who approved and the one who issued it. A repeated `vault.grant-issue` gives the answer of the first one and makes no second grant.

A Worker asks in the name of its person, and only for one of these: a secret of the Workspace that its own package names, the secret that a slot of a tool server in its package uses, or the Login of its person. Everything else gets the same refusal, whether the secret exists or not. For a tool server, the server must still be what the package has: a change of the server, of its tools or of its secret refuses the request. The Worker may have ended before a person decides, but its Agent, its person and the credential that started it must still be there.

## Verification

```bash
pnpm exec vitest run src/bootstrap/vault.test.ts src/vault/*.test.ts
pnpm run lint
pnpm run typecheck
pnpm run build
```
