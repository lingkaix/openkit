---
status: Accepted
id: action_retry_evidence
date: "2026-12-27"
level: L1
decider: LINE-M under the engineer's Action and retained-format rulings
ruling: "ENG-SPC-RULES-1227, ENG-FORMAT-GRANT-020-1224, independent format decisions 4b51d599 and 26aebdc4, LINE-M 368f9aaa and c82e1728"
discussion: "External Action review of consent, request identity and repeat evidence, 2026-12-27"
supersedes: 20261227-retire_stdio_mcp_declarations
---

# Preserve the original external Action request and its outcome

## Question

How can the Gateway distinguish another request from a repeat without changing the address of an existing approval or treating an uncertain write as safe to repeat?

## Options

Changing the connector approval namespace loses existing Gate addresses. Separate locks per origin let a second origin ask while the first request still owns the key. Checking only in process misses another caller between admission and the database write. Comparing the arguments before checking an unknown outcome misreports uncertainty as a conflict. A version without a binding revision misses a switch back to the same definition.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15, A-PRT-58–61/101–106, A-MED-8/12/16/17, A-POL-102–105 and A-FLT-2 apply.

## Choice

Keep both existing physical addresses and check both in the Workspace transaction that opens a Gate or starts an external write. Use the existing captured call and capability receipt, not a new request store. Give uncertainty precedence over a changed input. Keep a known completion distinct from permission to disclose it. The existing Gateway receipt and the History Gate supply different evidence; neither current supply nor an argument hash can replace missing evidence.

## Premises

1. Both external origins use the same Workspace capability call key. The two deterministic Gate addresses can be derived before either writer acts.
2. The definition, binding generation and material can change independently. A missing result is not a JSON null.
3. An outside body field alone proves no conditional behavior. A generic conflict does not prove rejection of a precondition.

## Effects

- The supersession of [the earlier decision](20261227-retire_stdio_mcp_declarations.md) is limited to premise 2 and its `gateway-storage.ts` effect on optional receipt pins. The transport retirement and its other effects remain intact.
- `apps/nanocore/src/history/action-request.ts`, `history/action-approval-operations.ts` and `capability/gateway-storage.ts` retain the two Gate derivations and check existing reservations at the write boundary. Public Action consent uses the original requester and complete binding. Worker consent stays with the captured Worker Tool.
- `apps/nanocore/src/capability/gateway-storage.ts` and `generative-kernel/action-calls.ts` require both `version` and `bindingRevision` on new starts and successful settlements. A successful result has one representation: the original bounded value or the existing size omission. Old MCP evidence without pins cannot match by default. Incomplete or contradictory outcome proof requires recovery, including on changed input. The minimum-reader decision covers only a pinned closed target, not optional outer pins.
- `apps/nanocore/src/catalog/connector-compiler.ts` and `catalog/resource-catalog.ts` retain historical declaration digests, refuse unsupported body conditions for new use, withhold credential echoes of every length and distinguish observed completion from disclosure. Only a proved precondition failure establishes that rejection.
- `docs/core/retained-format-register.json` records the `externalActions` identity, reader boundary and rollback limits. The strict `targetKey` refuses an older lookup that would otherwise ignore the pins. The RC8 reader strips unknown outer members, so an outer version alone cannot establish this boundary.
- `apps/nanocore/src/history/approval-effect.ts` uses the canonical capture and current confirmed selection for an authorized grant. It does not persist another body. `generative-kernel/external-actions.ts` passes the original Thread and Turn to the Gateway. A real read request identifies Audit events without reserving a write key.
- `apps/nanocore/src/catalog/restriction-hold.ts` distinguishes the Workspaces that actually received the preceding binding. A neighbouring Workspace's read selection cannot erase the earlier write restriction after an absence. `catalog/connector-review.ts` and `catalog/resource-catalog.ts` compare the candidate only in Workspaces where it would serve.
- `apps/nanocore/src/contract/action-preview-boundary.test.ts` checks the private destination refusal and denial path. `catalog/connector-version-switch.test.ts` and `generative-kernel/action-lifecycle-m3.test.ts` check the closed target and the ordinary summary separately from the authorized detail.
- The deciding cases are in `apps/nanocore/src/contract/m3-joined-actions.test.ts`, `contract/m3-action-lifecycle.test.ts`, `contract/external-actions.test.ts`, `storage/action-receipt-fault-isolation.test.ts` and `catalog/connector-compiler.test.ts`.

## Reasoning

The existing Gateway transaction already reserves a request before contact. Checking the History owner in that transaction closes the race without a new durable identity. Existing receipt fault isolation keeps a damaged Action from preventing unrelated usage reads or exports. A backup cannot establish what happened outside Core after its cutoff.
