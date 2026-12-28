# Policy

This directory decides whether a subject may do something now, and records that decision. The rules of the evaluation are in `@openkit/policy-kernel`; this directory gives it the current facts.

- `workspace-access.ts` turns memberships, Tokens, delegations and Policy into the graph that the kernel evaluates, and lists what a member may do.
- `default-policy.ts` checks the entry class before a person can open, confirm or update a Channel or add or change a connection. Only a non-model caller may remove a connection, which closes all Channels on it. Removal and an unchanged retry still require the normal owner checks.
- `interception.ts` runs a decision that people can narrow with rules and approvals. A narrowing step can refuse or ask for a person; the kernel decides last, and only it can allow. The code can also ask a reviewing Agent, but no production code supplies one.
- `statements.ts` defines the operations and limits that a Policy statement can name. The route groups `worker-control` and `nanohost` have no switch: Core ends and recovers work through them, so a change that adds such a switch is refused, and a stored one has no effect. `policy-revision-sql.ts` and `policy-revision-kind.ts` supply Policy's sole typed registration for Configuration's scoped revision owner (`../config/index.ts`), storing immutable normalized Server Policy revisions in Core SQLite and Workspace Policy revisions in Workspace SQLite with a single mutable head pointer in `policy_heads`. `policy-upgrade.ts` owns one-time offline a1 conversion (distinguishing `shipped-defaults` from `admitted-import` and retiring legacy JSONC `policy.mediation`), and `policy-offline-apply.ts` owns stopped break-glass publication. `configuration.ts` prepares Policy administration candidates against the active SQLite revision. `admitted-document.ts` binds the active SQLite Server and Workspace Policy snapshots read off-Main without scanning `permission_decisions`.
- `policy-port.ts` is the native-worker-safe Policy entry (`evaluateActionAuthorityWithFacts`, `readThreadPolicyFacts`, `evaluateThreadVisibility`) with zero `@openkit/app-api-schemas` imports. `action-conditions.ts` owns the Main-side unified Action authority and disclosure entries (`evaluateActionAuthority`, `evaluateDisclosureAuthority`, `actionConditions`, `actionConditionsWithDigests` (pass the exact App member and, for Workers, the admitted agent and represented people), `externalActionWriteExceptionsWithDigests`) across direct, Worker, delegated, scheduled, and nonmember callers, reusing compiled per-revision Policy indexes from `compiled-policy.ts`. `resource-policy-*.ts` handle a request for access to a Workspace resource, its Review and its application.
- `worker-lineage-authorizer.ts` ties a call of a Worker to the admission of its Turn.
- `worker-environment-maintenance.ts` checks the author's current right to activate and the Server permission for one Agent. The author, authority and sole human subject are the same person. The action is `worker-environment.maintenance-apply`; the resource and lifetime anchor are the same Server Agent. `notAfter` is optional. The grant gives no ordinary access.
- `operations-agent-policy.ts` uses the same evaluation for the Assistant's administration entry. It needs `status`, `image-diff` and `failed-step` in one grant's `agentOperations`. Reading Server Knowledge and proposing a finding each need their own operation in that grant. The approval text lists the permitted operations. Omitting the list allows only mechanical selection.
- `permission-decisions.ts` and `policy-storage.ts` store decisions and their audit events. `retained-records-v1.ts` reads the stored form. `decision-rules.ts` compares the statements that a stored decision names with the present Policy, for an administrator.

`policy-proposal.ts` binds the original proposer, submitted edit and prepared edit to the reviewed predecessor, installation and affected Workspace generations. Candidate publication refuses a missing History reader. `resource-policy-edit.ts` reconstructs the approved change using the recorded requester and time. It checks the deciding credential separately from the applying credential.

Only creation initializes a fresh scope. A missing head on an existing scope requires recovery. Stopped conversion retires authored Policy sections only after their database commits.

## Rules

- A decision is stored in the database of its owner: server, person or Workspace. Its summaries hold no secret and no content.
- A check runs again directly before the effect. An earlier allow does not cover a later change.

`policy-port.ts` projects `selectActionRestrictions(document, nowMs)` from an admitted document for catalog switches. A source does not need to be present to have a restriction. At use, pass the verified source ID, scope for an external source, actual member, exact version and canonical binding digest to `evaluateActionAuthority`. Recheck it before returning results. A Workspace or Thread disclosure check alone does not authorize an Action.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/policy` and the tests of the operations that you changed, and then the package gates.
