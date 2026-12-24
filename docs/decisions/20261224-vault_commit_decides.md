---
status: Accepted
id: vault_commit_decides
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "direction-vault-outcome-1223, and the two answers of 12-23 about a publication that fails and about the archived clauses"
discussion: "CLEAN-BASE-1222, review2-bk-opus-2efa218f4 A1, A2 and B1; a consultant without earlier context derived the same rule (consult-vault-outcome-1223)"
supersedes: none
---

# The commit of the metadata decides each change of a secret

## Question

A change of a secret writes to two places that share no transaction: the encrypted files and the metadata in Core. Two archived clauses wrote the files first for a creation and a rotation, and required proof of the erased files before a removal counted as done. After a refused commit the old secret did not work any more, and a removal could wait for a file. Which of the two places decides, and who finishes the other one?

## Options

- The files first, as the archived clauses say. Rejected. A refusal or a crash after the file step has already changed the secret for everybody.
- A new record for each change that is under way. Rejected. The metadata and the files already hold the facts that a repair needs.
- The commit first, and whoever meets an unfinished file finishes it. Rejected. A use, a grant or a status that writes backend state is too close to the implicit repair that A-VLT-15 and A-VLT-16 forbid.
- The commit decides. The change itself writes its files, and only an unlock or the start of Core finishes what it could not. Chosen.

## Criteria

Engineering Doctrine D-P8, D-P13 and D-P15. Core anchors A-VLT-2, A-VLT-7, A-VLT-12, A-VLT-13, A-VLT-15 and A-VLT-16. No anchor states an order between the files and the metadata, and this record changes none of them and no stored format.

## Choice

- **Order.** A creation and a rotation prepare a version that nobody can use, store it in the metadata, and then publish it in the files. A withdrawal stores the withdrawal first and erases afterwards. The change is made if and only if its commit happened.
- **A refusal** changes nothing for anybody, and the prepared version is discarded.
- **A publication that fails.** The same request tries it three times. When it still fails, the answer is the error `vault_unlock_required`: the change was made, and the secret can be used after the Vault is unlocked again. The Audit records the change as made. Until then each use, each new grant and each further rotation of this secret is refused for the same reason.
- **Who finishes the files.** Only an unlock, which the start of Core includes. It publishes a stored version, discards one that was never stored, and erases the material of a withdrawn reference. A use, a grant and a status finish nothing.
- **A new grant** and a request for one need the active reference and exactly its stored version in the files, for its owner. This is one check for secrets of a Workspace, of a shared tool server and of a Login.
- **A withdrawal** succeeds when it is stored and its uses have ended. Whether its material is erased does not change that answer.

What stays in force from the archived clauses:

- No reference ID is used again. A withdrawn reference and its history stay.
- A stored entry that no reference names is not live, and nobody makes a reference or an account from it.
- Material that is missing, damaged or ambiguous, and files that are ahead of the metadata, stay closed. Core names them in its log and never erases them by itself.
- The material of a withdrawn secret stays to be erased until that is proved. The next unlock and the same request do it again.
- The strict checks of an entry, its owner and its versions, the fence of an account and the one-credential rule of an account stay as they were.

One gap is known and stays open. An administrator cannot see through the product that the material of a withdrawn secret is not erased yet. Only the log of the server says so (`vault_withdrawn_secret_kept`). Nobody can use the material, but a person who withdraws a leaked secret cannot learn when its last copy in the store is gone.

## Premises

1. A prepared version is authenticated, holds everything that its publication needs, and is named by nothing that a use reads.
2. One Core uses a deployment at a time, and the changes of its Vault run one after the other.

## Effects

- `legacy:docs/specs/20260721-provider_subscription_accounts.md`, only for the order, the settlement and the condition for the success of a removal: lines 96, 98, 100, 102, 104, 106 and 108; in lines 138 and 154 the order of a deletion and a logout; in line 180 the last sentence; lines 311, 314, 316, 317 and 318.
- `legacy:docs/specs/20260704-vault_backend_implementation.md`, for the same three subjects: in line 58 that a creation stores the files first and that a withdrawal succeeds only after its material is destroyed; in line 71 the end of a failed or interrupted change; in line 78 the same for the key of a provider; in line 108 that a rotation makes its version current in the files at once; in line 126 the reference to that order.
- Error code `vault_unlock_required` (409) in the changes of a secret, in `vault.grant-create`, `vault.server-mcp-grant-create`, `vault.grant-request` and `vault.grant-issue`, and in the operations of a provider subscription account.
- The failure code `unlock-required` in the record of a use, which is open text.
- `apps/nanocore/src/vault/vault-commit-decides.contract.test.ts` owns the outcome of each change and the check of a new grant, `apps/nanocore/src/vault/vault-unlock-state.test.ts` the work of an unlock, `apps/nanocore/src/contract/interrupted-secret-changes.test.ts` the public answers for an interrupted replacement and for files that are ahead, and `apps/nanocore/src/llm/provider-subscription-accounts.contract.test.ts` the accounts.

## Reasoning

Exactly one of two places can decide without a shared transaction. The metadata already decides who owns a secret and whether it is withdrawn, so it also decides which version is current. Then every failure has one reading: before the commit nothing happened, and after it only file work is left. The person who asked is the first to learn that this work did not succeed, because the same request does it. Finishing it later belongs to one step with an owner, so that no read of the Vault changes it.
