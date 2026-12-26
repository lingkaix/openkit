---
status: Accepted
id: administrator_supply
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD with ACCESS-LEAD and QUALITY-LEAD
ruling: "SUP-ADMIN-CLI-DELEGATION-1219, applied to supply by CONNECT-LEAD on 2026-12-26"
discussion: "Administrator sessions and technical operations, 2026-12-26"
supersedes: none
---
# A signed-in administrator can manage supply

## Question

How does Core recognize the person managing providers, connectors and catalog entries?

## Options

- Require the operations delegation from everyone. Rejected because that delegation governs agents using Tokens. A person signs in to act directly.
- Decide separately in each handler. Rejected because discovery, admission and checks before a write need the same answer.
- Use the current administrator fact in the supply entry rule. Chosen because it covers Server and Workspace operations together.

## Criteria

Engineering Doctrine D-P6 and D-P15. Policy A-POL-60, A-POL-61, A-POL-74 and A-POL-80.

## Choice

Core checks current deployment administrator authority when it evaluates the supply entry rule. A signed-in administrator and the local user act directly. A presented administrator Token also needs the operations delegation. Each operation retains its resource checks.

## Premises

The Policy evaluator already resolves current authority from the presented credential. The local user is the administrator in local mode.

## Effects

- `apps/nanocore/src/policy/default-policy.ts` uses the required `EntryFacts.administrator` in `entryClasses` for supply, including Gateway and provider file writes.
- `packages/app-api-schemas/src/connector-operations.ts` includes `user-session` in the credentials of `administration.connector-stage`, `administration.connector-inspect`, `administration.connector-select`, `administration.connector-disable` and `administration.connector-remove`.
- `apps/nanocore/src/generative-kernel/light-app-operations.ts` checks the person or the exact delegated credential in `authorizeSupply` for both a Light App catalog write and its replay.
- `apps/nanocore/src/contract/administrator-supply.test.ts` exercises the public supply operations under the four Policy anchors.

## Reasoning

Commit `1fcb38435c` introduced the supply entry rule. Commit `4cb996eb5c` moved it to the default Policy. Reusing the administrator check that Core already applies to Server operations keeps the answer current across the lifetime of a session.
