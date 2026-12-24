---
status: Accepted
id: worker_gets_a_secret_as_a_file
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222 row 47, plan agreed 01:02Z; 01:14Z: an incomplete value can be read during a replacement, no Host change, the receipt only after the Host compared the whole new value, and no answer means that neither receipt counts"
discussion: "CLEAN-BASE-1222 capability table, row 47"
supersedes: none
---

# A Worker gets a stored secret as a file, and a newer version in the same file

## Question

An Agent can declare that it needs a stored secret as a file. Core refused every Worker of such an Agent since `20261210-convergence_b5_vault_policy`, although the Host can keep the file outside of everything that is retained. How does the secret get there, and what happens to a Worker that runs while the secret is rotated?

## Options

- Give every secret as an environment value. Rejected. Programs that read a key or a certificate need a file, and an environment value cannot change while the Worker runs.
- Let the Worker or an operation of its own ask for the file after the start. Rejected. The Host prepares the target when it makes the Sandbox, and a program that starts before its file exists fails for a reason that nobody sees.
- Deliver the files between the creation of the Sandbox and the start of the session. Chosen.
- Refuse a rotation while a Worker has the file, or stop that Worker. Rejected. A long Task would lose its work for an ordinary rotation.
- Replace the whole directory, so that a program sees the earlier or the new value and never a part. Not now. The Host writes the new value into the mounted file, because a file that takes its place would not be seen inside the Sandbox. A change of the Host is recorded as a finding for after v0.2.0.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. Core anchors A-VLT-3, A-VLT-5, A-VLT-9 to A-VLT-13, A-VLT-17, A-VLT-18, A-VLT-20 and A-VLT-21.

## Choice

- **Delivery.** The request that creates the Sandbox names each file by its plan, its receipt, its target and the protection that it needs, and never its value. Core checks the grant, the secret and the rights of the person, writes the plan, lets the Vault record the use, and checks again right before the bytes leave. The Host compares the whole value and proves that the file is ephemeral, outside retained storage and excluded from capture and export. Only then Core writes the receipt, and only after all files the session starts. Without the proof there is no receipt and no Worker.
- **Replacement.** A rotation changes no file by itself. `vault.binding-replace` gives a running Worker the current version in the same file. Its caller names the plan, the receipt that counts now and the version. The rights of the caller and the saved Policy of the Workspace decide (`vault.use`), once more right before the effect, and one Audit event says how it ended.
- **What a program sees.** During the replacement a program in the Sandbox can read an incomplete value. It must read the file again.
- **The receipts.** The new receipt takes the place of the earlier one in one write, after the Host compared the whole new value. When the Host does not answer, the end is unknown: the earlier receipt becomes `stale-session`, there is no new one, the answer is 409 `recovery_required`, and Core asks the Worker to stop, because it may work with a part of a value. Its Turn ends as `interrupted` with the code `credential_replacement_unknown`.
- **The files of the Worker.** The Host looks for the earlier and the new value before Core takes any file. Core cannot read a replaced version again. So when Core restarts between a rotation and the collection of the files, they cannot be checked and stay in the directory, as after every other rotation.
- **An environment value** cannot be replaced. The request for it is refused, and the next Worker gets the current version.

## Premises

1. A Sandbox with a stored credential serves one Turn (A-VLT-21), so its stop ends no other work.
2. The Vault records a use before the value leaves Core, so a withdrawal during a delivery or a replacement also finds this Worker.
3. The Host prepares the target of a file only when it makes the Sandbox.

## Effects

- `20261210-convergence_b5_vault_policy`: the unavailable delivery and replacement of ordinary bindings is replaced for stored secrets in files. What that record says about logins stays.
- `vault.binding-replace`: works for a file of a running Worker. Error codes `credential_binding_not_found`, `credential_binding_changed`, `credential_material_changed`, `credential_binding_not_live`, `credential_binding_unavailable` and `recovery_required`.
- The end of a Turn: error code `credential_replacement_unknown`.
- `apps/nanocore/src/contract/a-worker-gets-a-secret-as-a-file.test.ts` owns the behavior.

## Reasoning

The Host already has the whole mechanism for a protected file, and the package, the plan and the receipt already have a place for it. What was missing is one deciding owner in Core at the moment of the effect. The start of the Worker is that owner for a new Turn, as for an environment value, and the run that is in memory is that owner for a replacement. Core cannot prove what a program read, so the receipt speaks only of what the Host compared.
