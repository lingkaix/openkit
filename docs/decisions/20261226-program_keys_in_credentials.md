---
status: Accepted
id: program_keys_in_credentials
date: "2026-12-26"
level: L1
decider: CONNECT-LEAD
ruling: "sprint-connect, whole-unit approval of program keys in the list of credentials, 816c0c3dfd..3771b67991"
discussion: "sprint-connect Part A, credential inventory, program key replacement and the waiting program request"
supersedes: none
---
# End the program key a person reviewed

## Question

How can a person end a program key from the credential list without ending a replacement or losing access to the other credentials?

## Options

- Select only the connection. Rejected. Repeating an end after a lost reply could stop a different program using a newer key.
- Store a second identifier beside the key. Rejected. The extension can name an issuance without adding a stored field.
- Select the connection and the issuance together. Chosen. The extension can check the same name before the stop and at the change without exposing the stored hash.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15; A-IDN-7, A-IDN-12 and A-EVD-1.

## Choice

The credential list takes the name and last use from one extension answer. The final management check follows the other reads. The existing signed-in person rule for ending credentials also covers program keys. A missing extension answer leaves other credentials available and the list explicitly incomplete.

## Premises

1. Replacing a program key preserves the connection and changes the issuance.
2. A request that already ended its target can be repeated after the answer was lost. Finding no such current key proves no further action for Audit.

## Effects

- `docs/core/identity.md`, A-IDN-7 and A-IDN-12: enforcer references only.
- `packages/app-api-schemas/src/inbound-credentials.ts` and `packages/app-api-schemas/src/inbound-credential-operations.ts`: the `extension-key` item and selector, `credential.list` and `extensionKeysUnavailable`, and the `credential.revoke` input.
- `apps/nanocore/src/contract/a-program-key-is-in-the-list-of-credentials.test.ts`: list and end authority, replacement, restart, the held program poll and availability of other credentials.
- `apps/nanocore/src/storage/credentials-stay-listed-while-an-extension-is-silent.test.ts`: the bounded list when the extension does not answer.

## Reasoning

The existing program address exposes both sides of the decision. A poll can receive its first offer after a repeat for the previous key. Ending the current key wakes the wait without an offer and the same key is then refused.
