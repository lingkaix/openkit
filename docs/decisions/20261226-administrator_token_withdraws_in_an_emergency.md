---
status: Accepted
id: administrator_token_withdraws_in_an_emergency
date: "2026-12-26"
level: L2
decider: "Engineer (ENG-VAULT-TEXTS-YES-1226)"
ruling: "ENG-VAULT-TEXTS-YES-1226, 2026-12-26, with the reading of the access reader of the same day"
discussion: "Emergency withdrawal with an administrator Token"
supersedes: none
---

# An administrator Token with the operations delegation can do the emergency withdrawal

## Question

The engineer decided that an administrator Token counts for the management of stored credentials. Which administrator Token can do the emergency withdrawal of a Workspace secret, and what do other Tokens learn?

## Options

- Keep the emergency withdrawal for signed-in people only. Rejected by the ruling: it only takes access away, it belongs to operation and management, and an administrator without a browser needs it.
- Accept every administrator Token. Rejected. The ordinary withdrawal and the preview, which names the Workers that have the value, need the operations delegation. The stronger act would then have the weaker entry, and a Token without the delegation could not read first whom it stops.
- Accept an administrator Token with the operations delegation, as the ordinary withdrawal does. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15, Core anchors A-VLT-13 and A-IDN-21, and AGENTS.md S-1 and Q-2.

## Choice

- "An administrator Token" in the ruling is read here as an administrator Token with the operations delegation. This locks no administrator out: the server owner turns the delegation on with `token.set-delegation`, also with the original bootstrap credential and without a browser.
- `vault.secret-emergency-revoke` has the same entry rule as `vault.secret-revoke` and `vault.withdrawal-preview`: a signed-in person or a delegated administrator Token. There is no new caller class.
- A User or Workspace Token whose person has the right to withdraw receives `403 human_session_required`, with a sentence that names both ways. Everybody else receives the ordinary refusal, which does not tell whether the secret exists. This includes an administrator Token without the delegation, a Worker, a coordinator and every other model.
- Core reads the right again directly before it stores the withdrawal. A Token that was revoked, or that lost the delegation meanwhile, withdraws nothing.
- The answers over `/mcp` follow the same admission. An administrator Token has no entry to `/mcp`, as before.

## Premises

1. The entry rule of the ordinary withdrawal and of the preview is the operations delegation.
2. `token.set-delegation` accepts the original bootstrap credential.

## Effects

- `docs/decisions/20261226-two_kinds_of_credential_withdrawal.md`: its clause that the emergency withdrawal of a Workspace secret is for a signed-in person only no longer holds. The rest of that decision stays.
- `docs/core/identity.md`: `A-IDN-21` names its test by the new title. The rule does not change.
- `@openkit/app-api-schemas`: the credentials and the description of `vault.secret-emergency-revoke`.
- `apps/nanocore`: the entry rule in `policy/default-policy.ts` and the refusal in `operation-admission.ts`.
- `apps/nanocore/src/vault/README.md` and `skills/openkit-ops/references/nanocore-data-root-config.en.md`: who can do the emergency withdrawal, and how the delegation is turned on.

## Reasoning

Both withdrawals only take access away, and the emergency withdrawal also stops Workers. The same entry for both keeps one rule for the caller, and the preview stays available to everybody who can act on it.
