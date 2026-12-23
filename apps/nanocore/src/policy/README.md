# Product Policy Bridge

This directory owns NanoCore's product Policy projection, authored Policy admission, I16 mediation and pending-request admission.

The Policy agent participant refuses new execution while `security.pauseAgentWork` is set. Its current model boundary repeats the check immediately before the first Provider submission; ordinary interception retains its existing failure/escalation behavior.

The `policy` interface domain (this directory plus the permission-decision and server-settings Storage schemas) is CLOSED for the migration and deep-module close-out. CorePolicy and the two deep-module cuts are complete; the storage-access ratchet enforces the shrink-only E/I ceilings in `scripts/storage-path-baseline.json`; importer cardinality is diagnostic.

## Boundaries

- `permission-decisions.ts` maps policy-kernel outcomes into redacted, scope-owned decision and audit records.

- Configuration reload policy belongs in `packages/config-schema`; boot policy-kernel loading belongs in `../bootstrap/`.

- Keep subject, resource, and context summaries redacted and write them only to the database for their declared owner scope.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/policy` and the affected route or workflow tests, then the NanoCore package gates.

See [Policy Enforcement Mapping](legacy:docs/specs/20260703-policy_enforcement_mapping.md).
