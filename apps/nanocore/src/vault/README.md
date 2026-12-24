# Vault

This directory owns NanoCore's encrypted-file Vault backend contract, unlock state, non-secret reference and grant records, audited material resolution, Vault use evidence, and Vault operation implementations.

Login quarantine is visible through the existing redacted Login inventory and User Audit. It has no Attention notification source. [Issue #708](https://github.com/lingkaix/openkit/issues/708) tracks owner notification after v0.1.0; the credential integration adds no notification scope or synthetic Pending Request.

## Boundaries

- `../storage/schema/` owns Vault table definitions and migrations.

- `../providers/vault-credential-resolver.ts` owns provider credential projection from Vault references.

- `../bootstrap/vault.ts` owns the boot-time Vault readiness projection.

- `@openkit/app-api-schemas` owns public Vault request and response schemas.

- Secret material must remain inside backend-private values and must never enter logs, diagnostics, durable evidence, or public responses.

- VaultGrant metadata requires immutable `issuance: target | imported-history`. Normal issuance writes `target`. `makeVaultHistoryInert` (`../storage/vault-portable.ts`) writes `imported-history` into the portable copy of a Workspace, including when the source record claims `target`; no other path writes it. Canonical readers refuse missing or unknown provenance, and duplicate issuance cannot upgrade imported history. Injection plans, Worker MCP and AEP preparation require target issuance before effects and retain each consuming owner's current-authority predicate. Reference rebind, restart and re-export do not promote a historical grant. Entity IDs use the shared Protocol allocator; their shape grants no authority.

## How a Change Is Decided

The commit of the metadata decides each change of a secret. A change is made if and only if that commit happened. The encrypted files only hold material: they prepare it before the commit, and publish or erase it afterwards.

- A creation or a rotation first writes the next version into the files. Nobody can use this version, because neither Core nor `state.json` names it. Core then stores the version in the metadata, and the files publish it. When the commit is refused, the old version still works and the prepared one is discarded.
- The change itself owns its publication and tries it three times. When it still fails, the answer is `vault_unlock_required`: the change was made, and the secret can be used after the Vault is unlocked again. The Audit says that the change succeeded. Until then each use, each new grant and each further rotation is refused for the same reason. A use that comes between the commit and the publication of a running change waits for that change.
- A withdrawal commits first and ends the open uses. Its material is erased beside that. Erasing changes neither the answer nor the Audit. When it fails, the log says so (`vault_withdrawn_secret_kept`) and the next unlock repeats it.
- When the answer of a commit is lost, `vault-storage.ts` reads whether the change is stored, so the caller gets an ordinary answer. Only when Core cannot read it either is the end unknown: the caller gets `recovery_required` (a provider key keeps its own code `provider_api_key_recovery_required`), the Audit says `unknown` once, the open uses of a withdrawn or replaced credential are closed, and the prepared version stays until the next unlock reads what is stored. When the change turns out to be stored, a use says `vault_unlock_required` until then.
- A use needs the active reference in the metadata and gets exactly the version that the metadata names. What the files say about versions permits nothing. A new grant, or a request for one, needs the same: the files must hold exactly the stored version for its owner (`usable-secret.ts`).
- An unlock, also the one at the start of Core, settles what a crash or a failed file step left (`settled-vault-files.ts`): it publishes a committed version, discards a version that was never committed, and erases the material of a withdrawn reference. It guesses nothing, and no use, grant or status does its work. Published material without a reference, and files that are ahead of the metadata, stay as they are, nobody can use them, and the log names them (`vault_references_need_inspection`).

The files of a reference can be ahead of its metadata only from v0.2.0-rc.4 or earlier, where the file step came first and a fault could come between both steps. Such a reference stays closed. A new secret for the same reference makes it usable again, and a subscription account needs its removal and a new sign-in.

Four limits are accepted. Only the log says that the material of a withdrawn secret is not erased yet; no operation shows it to an administrator. A crash between a commit and an Audit event that is written after it leaves the change without that event: the stored fact decides, and the event only tells about it. When the commit of a refreshed subscription credential is refused, the refreshed token is discarded although the provider may have ended the old one, and the person signs in again. Data goes forward only: v0.2.0-rc.4 and earlier refuse a reference that still has a prepared version.

## File Map

- `vault-backend.ts`, `vault-encrypted-file-*`, `vault-key-file.ts`, and `vault-store-directory.ts` own the encrypted-file backend contract and material storage mechanics.

- `removeSecretsOfWorkspaces` in `vault-encrypted-file-backend.ts` removes the stored secrets of deleted Workspaces, also while the Vault is locked. `../storage/README.md` tells when Core does it.

- `vault-unlock-state.ts` owns the process-local locked or available backend state. It holds the key, asks the file worker for each step, and runs the steps around a commit. Changes and unlocks run one after the other, so a prepared version belongs to the change that runs or to nobody.

- `settled-vault-files.ts` brings the files to what the metadata says at each unlock.

- `vault-references.ts` and `vault-grants.ts` own non-secret durable Vault records.

- `vault-references.ts` also owns idempotent insert evidence, advancement to a later material version, and atomic dependent-state revocation.

- `vault-use-audited-backend.ts` owns audited material resolution across server and workspace scopes. It decides each use on the metadata: on the reference that the caller has just read, or on its own read when the caller has none, and once more after the record of the use.

- `vault-steps.ts` is what the file worker does for the Vault. Each step opens the store, does one thing and ends without a wait.

- `recorded-vault-change.ts` is the one place that decides how a change of the Vault ended (`succeeded`, `failed` or `unknown`) and writes its one Audit event. The steps below it only return or throw. A record that is written in the same transaction as its change stays there: the narrowing of a grant and the changes of Server MCP secrets and grants. The grant of a shared Login has its record there too, and only a failure or an unknown end is written to the Audit of the person. The creation and the rotation of a Server MCP secret use both, under one Audit id: the transaction holds the record of a change that is made, and a failure gets its record afterwards.

- `ended-credential-uses.ts` is the one step for a change that takes a credential, or its earlier material, out of use: it closes the open uses before anybody gets an answer, also when nobody knows whether the change is stored. A step that fails too stays visible beside the lost answer. Every Server MCP rotation, revocation and narrowing passes it through `changeCredential` in `server-mcp-vault-operations.ts`, which always closes the shared sessions, and so does the removal of a subscription account. A withdrawal in a Workspace goes through `withdraw`, which also stops the Workers.

- No file of the Vault is used on the main thread. A message to the file worker carries a copy of the key and the material of that one step, both move with it, and the side that is done with them wipes them. A reason that names a file stays in the log of the server.

- A change runs under `asFileWriter`, so it waits while a copy of the whole deployment is made. The copy holds all of a change or nothing of it, and a read does not wait for it.

- An expired version is refused by the time alone. A read leaves its file, and a later change on the file worker destroys it.

- `knownSecrets()` is the one answer to whether a secret of the Server can be used, for everything that cannot wait: the diagnostics, the supply of the Gateway, a start of a Turn and the change of the credential of a provider. For each active reference it holds what the same check as a use said of the stored version. Core checks again after each unlock and each change, and before it answers a diagnostic. It permits nothing and repairs nothing: each use is decided for itself.

- `workspace-vault-policy.ts` lets the saved Policy of a Workspace decide about one effect on its Vault, right before the effect: for a person who issues a grant, replaces a file or takes a secret back from one Worker, and for a Worker each time that a secret is opened for it (`vault.binding-deliver`).
- `credential-helper-use.ts` reads a stored credential in the form of one credential program, or signs for the SSH agent. It decides nothing and records nothing.
- `worker-secret-bindings.ts` decides and records what a person asks about one secret of one Worker. A replacement gives a file its current version; Execution makes the change (`../runtime/worker-secrets.ts`) and proves it. A revocation takes a secret that the Worker got at its start back from that one Worker: it passes through `withdraw` like every other withdrawal, so the Worker is stopped, and the grant stays. `vault.binding-deliver` only reads the proof of a file, because the start of a Worker is the one place that delivers.

- `vault-admin-audit-events.ts` and `vault-operation-implementations.ts` own administrative audit projection and App API behavior.

## Runtime Lifecycle

- The encrypted-file backend becomes available only after its raw 32-byte master key authenticates `header.json`; an empty store may initialize the header, while a non-empty headerless store fails closed without mutation.

- `vault-key-file.ts` accepts only an absolute regular non-symlink file owned by the process user with exact `0600` mode and exactly 32 raw bytes, using one bounded no-follow descriptor read.

- The unlock state owns one mutable key buffer. Failed replacement, lock, orderly shutdown, and exit cleanup zero owned material; key-file and operation callers zero their temporary buffers in `finally`.

- Retained encrypted-file backend references fail locked after state replacement or lock, so a cleared key cannot be reused to write new material.

## Withdrawal

Every withdrawal of a credential goes through `withdraw` in `vault-operation-implementations.ts`: secret revocation, grant revocation and narrowing, the withdrawal of a shared login and login quarantine. A withdrawal stops every Worker that got the credential at its start or in a file: `closeRevokedCredentialBindings` finds the Workers from the VaultUse records and the injection receipts, so it also finds a Worker for which nobody confirmed the delivery, and the operation returns only when every Sandbox of these Workers is proved to have ended. Without that proof it fails with `credential_containment_unresolved` — the credential is withdrawn, the stop goes on, and the same request asks again — while a missing step after the proof fails with `recovery_required` and names the request that completes the withdrawal. The two mean different things. A Worker that got the credential only through a credential program is not stopped (A-VLT-13): the withdrawal succeeds, and `keptByTurns` in the answer names the Turns whose Worker keeps the credential. A Turn is in that list until the stop of its Sandbox is proved, also when the Turn itself ended before, and the same request gives the current list. An expiry alone stops no Worker. `../runtime/withdrawn-credentials.contract.test.ts` holds the behavior.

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

## Related Design

- [Vault Secret Injection](legacy:docs/specs/20260703-vault_secret_injection.md)
- [Vault Backend Implementation](legacy:docs/specs/20260704-vault_backend_implementation.md)
- [Worker Credential Access Declarations](legacy:docs/specs/20260703-vault_secret_injection.md#credential-access-declarations)
