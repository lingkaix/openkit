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

## File Map

- `vault-backend.ts`, `vault-encrypted-file-*`, `vault-key-file.ts`, and `vault-store-directory.ts` own the encrypted-file backend contract and material storage mechanics.

- `removeSecretsOfWorkspaces` in `vault-encrypted-file-backend.ts` removes the stored secrets of deleted Workspaces, also while the Vault is locked. `../storage/README.md` tells when Core does it.

- `vault-unlock-state.ts` owns the process-local locked or available backend state. It holds the key and asks the file worker for each step.

- `vault-references.ts` and `vault-grants.ts` own non-secret durable Vault records.

- `vault-references.ts` also owns idempotent insert evidence, active equal-or-next material-version advancement, and atomic dependent-state revocation.

- `vault-use-audited-backend.ts` owns audited material resolution across server and workspace scopes. The audited backend retains one actual material resolution over its original native Use and Audit acknowledgements.

- `vault-steps.ts` is what the file worker does for the Vault. Each step opens the store, does one thing and ends without a wait, so no other change of a secret comes between its check and its write.

- `recorded-vault-change.ts` is the one place that decides how a change of the Vault ended (`succeeded`, `failed` or `unknown`) and writes its one Audit event. The steps below it only return or throw. A record that is written in the same transaction as its change stays there: the narrowing of a grant and the changes of Server MCP secrets and grants. The rotation of a Server MCP secret uses both, under one Audit id, because its file step comes before that transaction.

- `ended-credential-uses.ts` is the one step for a change that takes a credential, or its earlier material, out of use: it closes the open uses before anybody gets an answer, also when nobody knows whether the change is stored. A step that fails too stays visible beside the lost answer. Every Server MCP rotation, revocation and narrowing passes it through `changeCredential` in `server-mcp-vault-operations.ts`, which always closes the shared sessions, and so does the removal of a subscription account. A withdrawal in a Workspace goes through `withdraw`, which also stops the Workers.

- No file of the Vault is used on the main thread. A message to the file worker carries a copy of the key and the material of that one step, both move with it, and the side that is done with them wipes them. A reason that names a file stays in the log of the server.

- A change runs under `asFileWriter`, so it waits while a copy of the whole deployment is made. A read does not wait for that copy. When the end of a change is lost, the caller gets `recovery_required` (a provider key keeps its own code `provider_api_key_recovery_required`), the Audit says `unknown` and not `failed`, nothing is undone on a guess, and Core reads again which secrets there are.

- An expired version is refused by the time alone. A read leaves its file, and a later change on the file worker destroys it.

- `knownReferences()` answers without a wait from what Core last read. It is a hint for availability and permits nothing: each use is proved at the store.

- `vault-admin-audit-events.ts` and `vault-operation-implementations.ts` own administrative audit projection and App API behavior.

## Runtime Lifecycle

- The encrypted-file backend becomes available only after its raw 32-byte master key authenticates `header.json`; an empty store may initialize the header, while a non-empty headerless store fails closed without mutation.

- `vault-key-file.ts` accepts only an absolute regular non-symlink file owned by the process user with exact `0600` mode and exactly 32 raw bytes, using one bounded no-follow descriptor read.

- The unlock state owns one mutable key buffer. Failed replacement, lock, orderly shutdown, and exit cleanup zero owned material; key-file and operation callers zero their temporary buffers in `finally`.

- Retained encrypted-file backend references fail locked after state replacement or lock, so a cleared key cannot be reused to write new material.

## Withdrawal

Every withdrawal of a credential goes through `withdraw` in `vault-operation-implementations.ts`: secret revocation, grant revocation and narrowing, the withdrawal of a shared login and login quarantine. A withdrawal stops every Worker that has the credential: `closeRevokedCredentialBindings` finds the Workers from the VaultUse records and the injection receipts, so it also finds a Worker for which nobody confirmed the delivery, and the operation returns only when every Sandbox of these Workers is proved to have ended. Without that proof it fails with `credential_containment_unresolved` — the credential is withdrawn, the stop goes on, and the same request asks again — while a missing step after the proof fails with `recovery_required` and names the request that completes the withdrawal. The two mean different things. An expiry alone stops no Worker. `../runtime/withdrawn-credentials.contract.test.ts` holds the behavior.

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
