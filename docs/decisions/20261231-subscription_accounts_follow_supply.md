---
status: Accepted
id: subscription_accounts_follow_supply
date: "2026-12-31"
level: L1
decider: Engineer decision ENG-SUB-ACCOUNTS-BY-AGENT-1231
ruling: "Setting up a server subscription account follows supply admission, and spending, Codex credit settings, and bringing in an existing login stay with the signed-in person"
discussion: "This record replaces one sentence of docs/decisions/20261225-app_exports_and_mutating_entry_classes.md. The rest of that record stands."
supersedes: none
---
# Setting up a server subscription follows supply

## Question

Who may set up a server subscription account, and which subscription actions stay with the signed-in person?

## Options

- Keep every provider-subscription operation with the signed-in person, including creating the account place and starting its login. Rejected. Setting up the account is the same kind of supply work as setting up an API key, and the person only approves the login at the provider.
- Add a new caller class, or an exception list outside the entry-class rules, for subscription setup. Rejected. Supply admission already exists in one place.
- Admit subscription setup with the same supply rule as an API key, and keep spending, Codex credit settings, and bringing in an existing login with the signed-in person. Chosen.

## Criteria

Engineering Doctrine `D-P11` and `D-P15`. One admission place. A refusal names what is needed and does not claim that a Workspace is missing.

## Choice

1. **Setup follows supply.** `provider-subscription.account-create`, `provider-subscription.account-update`, `provider-subscription.account-delete`, `provider-subscription.login-start`, `provider-subscription.login-cancel`, and `provider-subscription.account-logout` use the existing supply entry class. A signed-in person, or an administrator Token the server owner has allowed to manage supply, may run them. An administrator Token without that permission, every other Token, a Worker, and the Coordinator stay refused.
2. **Configuration kind `subscription` follows the same rule** on `config.apply` and `config.bundle-apply` only when the effective values of the three Codex spending choices (`codexUseCredits`, `codexAutoUseWeeklyReset`, and `codexAutoUseExpiringReset`) stay unchanged relative to the prior head (or product defaults `false`, `true`, `true` for a new slot). Omitting a field counts with its effective default, and returning to an earlier revision counts as a publication. Any change to those three fields by an administrator Token refuses the publication as a whole — across single apply, bundle apply, rollback, and replay — with `human_session_required` naming the field. Other supply failures keep their existing refusal.
3. **These three stay off administrator Tokens:** `provider-subscription.account-use-reset`, `provider-subscription.codex-settings`, and `provider-subscription.login-import`. Importing an existing login works only on the server's own machine with local access; its refusal never sends callers to the Web (`human_session_required` for a Token administrator, `deployment_admin_required` for a signed-in server administrator).
4. **This replaces one sentence** of `docs/decisions/20261225-app_exports_and_mutating_entry_classes.md`, Choice item 4, which said `provider-subscription.account-use-reset` and `provider-subscription.codex-settings` are human-only matching their seven provider-subscription siblings. The six setup operations above are no longer those siblings. The rest of that record stands, including export protection and the other entry classes.

## Premises

1. Supply admission is already decided in `apps/nanocore/src/policy/default-policy.ts`. Subscription setup uses that decision and does not add a class.
2. Spending quota, changing Codex credit settings, and importing an existing login are not setup. They stay with the signed-in person (or local access on the server's own machine for `login-import`).
3. The login answer still holds the address and the code for the person and never the resulting credential.

## Effects

- `apps/nanocore/src/policy/default-policy.ts` moves the six setup operations onto the supply list and leaves the three non-setup operations on the identity list. A failed subscription entry class says what is needed.
- `apps/nanocore/src/policy/config-scope-authority.ts` marks configuration kind `subscription` as supply, and `apps/nanocore/src/policy/config-publication-authority.ts` refuses any Token publication (single, bundle, rollback, or replay) that changes the effective value of `codexUseCredits`, `codexAutoUseWeeklyReset`, or `codexAutoUseExpiringReset`.
- `skills/openkit-ops/references/nanocore-data-root-config.en.md` records the supply-admission and spending-choice rules for subscription configuration. Other living manuals take this record's rule when their claims are free.

## Reasoning

An agent that the server owner has allowed to manage supply can prepare a subscription account the way it can prepare an API key. The person still approves the provider login, and still is the only caller who can spend quota, change Codex credit settings, or bring in an existing login. Putting that split in the existing entry-class rules keeps the refusal next to the decision.
