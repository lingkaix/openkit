---
status: Accepted
id: vault_session_fields
date: "2026-12-29"
level: L2
decider: Engineer
ruling: "ENG-FORMAT-GRANT-020-1224, Sprint 2 D23, D24, D48 and D49, LINE-M de76f4e5 and deb2c162"
discussion: "RC10 review of same-login maintenance and Action approval on 2026-12-29"
supersedes: none
---
# Keep interactive login deadlines with the selected Vault value

## Question

How can Vault retain the original start of a login, identify when it must stop and keep unrelated approvals bound to the reviewed versions?

## Options

- Store only the earliest known end. When that field changes, the next earliest bound has already been lost.
- Keep cookie state in the Gateway. A restart or restore could then select a different version of the login and its deadlines.
- Keep the current field deadlines with the sealed material and let Vault compare resolved approval slots. This retains the evidence for the chosen version in one owner.

## Criteria

The [Vault](../core/vault.md) owns the material and its use. A new human login ends consent even if the account is unchanged. The exact observed version remains necessary for delivery and for discarding late replies.

## Choice

Store an interactive login’s first version and start together. Record every declared field, whether it is required and its known end, if any. Use the earliest required end and the hard session limit. Preserve an earlier rejection on equal versions. Treat a missing field as missing evidence.

## Premises

The deployment uses the same owner databases for recovery. A field with no known end can still be required. Ordinary MCP and HTTP connector selections cannot prove that two versions belong to one uninterrupted interactive login.

## Effects

- The Core and Workspace journals append `0018_vault_session_fields`. The User journal appends `0012_vault_session_fields`. The **Vault encrypted values** entry of the [retained format register](../core/retained-format-register.json) identifies the anchors and field relation. The same material owner reads, replaces and clears the rows. The Workspace copy and both restore paths check them. A portable export omits them.
- The **External MCP tools and HTTP connector Actions** entry describes the person catalog revision and Worker review inputs. `generative-kernel/action-calls.ts` uses `vault/vault-port.ts` for each inspected slot at proposal and recheck. In the absence of a proved interactive selection, the credential vector, connection identity and single credential version remain exact. Approval history keeps the integer capture. Policy and delivery use the live version.

## Reasoning

A required field that lasts three hours still limits the login after a shorter field changes. Keeping the deadline for each field makes that limit recoverable. A replacement login may reuse the same names and account, so they cannot establish continuity for a waiting write.
