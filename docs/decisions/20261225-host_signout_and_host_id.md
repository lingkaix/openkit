---
status: Accepted
id: host_signout_and_host_id
date: "2026-12-25"
level: L1
decider: Clean base sprint primary
ruling: "Plan row host-signout-finishes-1225 of 2026-12-25 (SUP-PRIMARY-ROWS-1225, SUP-HOST-OP-NAMES-HOST-1225), with contract review by 28e5fe96 (S-6, S-8) on 2026-12-25"
discussion: "Design review between primary, S-6/S-8 owner, and Web owner; replaces silent failure on repeated sign-out and unaddressed configured-Host mutations"
supersedes: none
---
# A Host sign-out finishes on repeat, and Host operations name their Host

## Question

Two defects affected NanoHost transport administration: (1) `nanohost.decommission` revoked Tokens and marked the identity decommissioned before closing the live session, clearing credential slots A and B, and writing the Audit event, so any failure after the commit left credential files and the missing Audit event behind while a repeat request failed with `conflict`; (2) `nanohost.enroll`, `nanohost.token-issue`, and `nanohost.decommission` acted on whichever Host Core's configuration named without requiring the caller to identify the Host it meant. How should sign-out become resumable without duplicating Audit events, and how should administrator Host operations bind to the intended Host without adding stored columns or compatibility shims?

## Options

- Leave `nanohost.decommission` single-shot and ask administrators to remove credential files by hand after a partial failure. Rejected. A partial failure leaves both credential files and the sign-out Audit event missing with no public recovery path.
- Add a new table or column to record sign-out progress or the initiating administrator. Rejected (`AGENTS.md` DA-3). Existing `decommissioned_at` on `nanohost_integration_identities`, `revoked_at` on `nanohost_transport_tokens`, and `audit_events` in `core.sqlite` already hold every fact required.
- Make `nanohost.decommission` idempotent on an already-decommissioned unfenced Host using stored `decommissioned_at` and atomic Audit deduplication in `core.sqlite`, and add required `hostId` to `nanohost.enroll`, `nanohost.token-issue`, and `nanohost.decommission` with one shared mismatch check. Chosen.
- Keep optional `hostId` or an old empty-object form beside the new input. Rejected (`AGENTS.md` DA-1).
- Expose the configured `nanohost.identityId` from `nanohost.runtime-target` before first connection so callers can read it automatically. Rejected. Pre-connection `nanohost.runtime-target` returns 404 by design, and auto-filling the check from Core's own configuration would defeat the confirmation; administrators read `nanohost.identityId` from server configuration for initial enrollment.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P8, and D-P15; `AGENTS.md` DA-1, DA-3, S-1, S-5, and W-12 (following `nanohost.fence` for naming the Host and finishing cleanup on repeat).

## Choice

1. **Idempotent sign-out (`nanohost.decommission`).** When `decommissionInTx` runs for a Host whose `nanohost_runtime_targets.lifecycle_state` is `'Fenced'`, it refuses with `nanohost_fenced` (409) so a fenced Host never gains a spurious sign-out event. When the identity is `'active'`, `endHostCredentialsInTx` revokes every non-revoked Token at `decommissionedAt` and marks the identity `'decommissioned'`. When the identity is already `'decommissioned'` (and not fenced), `decommissionInTx` returns the stored `decommissionedAt` and the Tokens whose `revoked_at` matches `decommissionedAt`, so the first attempt and every retry report the exact same `revokedTokenCount`. Subsequent cleanup steps (session authority fencing and durable target close, verified slot A/B removal, and Audit write) all run idempotently. The Audit event uses a deterministic UUIDv5 ID derived from `(deploymentId, identityId, decommissionedAt)` via `deriveEntityId('aud', ...)` and inserts atomically through `recordServerAuditEventOnce`, which skips insertion when either that ID already exists or a succeeded `nanohost.transport.decommission` event with an allocated ID (UUIDv7) for the same identity since `decommissionedAt` does (covering sign-outs completed with random IDs before this change). An event with a derived ID never stands for another sign-out, so two sign-outs keep two events in any order of their writes. When a second administrator retries an interrupted sign-out whose Audit event was not yet written, the Audit event names the administrator whose request writes the event, because nothing in the Host store records the earlier requester and no new column is added. Re-enrolling the Host clears `decommissioned_at`, so a later sign-out gets a new `decommissionedAt` and its own Audit event.
2. **Required `hostId` on configured-Host operations.** `nanohost.enroll`, `nanohost.token-issue`, and `nanohost.decommission` each require `hostId: HostIdSchema` (`z.string().min(1).max(256)`, shared with `nanohost.fence-read` and `nanohost.fence`). A single helper `requireConfiguredHostMatch` runs after server-mode and config presence checks and before any Host storage read or write, refusing any mismatch with HTTP 409 `nanohost_host_mismatch` without printing the configured identity. `nanohost.token-rotate` and `nanohost.token-rotation-abort` already verify that the named Token's owner matches the configured `identityId` and `deploymentId` before any write; regression cases hold that invariant. `nanohost.runtime-target` remains unchanged.

## Premises

1. The Host store (`nanohost.sqlite`) and Core store (`core.sqlite`) remain separate databases (`AGENTS.md` S-5), so cross-store idempotency relies on stored `decommissioned_at` plus deterministic Audit deduplication rather than a distributed transaction.
2. No stored schema, table, or column changes are introduced.

## Effects

- `packages/app-api-schemas/src/nanohost.ts`, `nanohost-operations.ts`, and `host-fence-operations.ts`: export shared `HostIdSchema`; require `hostId` on `nanohost.enroll`, `nanohost.token-issue`, and `nanohost.decommission`.
- `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: updated digest for settled `nanohost.enroll` and breaking-change entries for `nanohost.enroll`, `nanohost.token-issue`, and `nanohost.decommission`.
- `apps/nanocore/src/auth/nanohost-operations.ts`, `nanohost-transport-codecs.ts`, `nanohost-transport-token-store.ts`, `apps/nanocore/src/storage/nanohost-transport-storage-ops.ts`, and `apps/nanocore/src/audit-events.ts`: shared `NANOHOST_HOST_MISMATCH_REFUSAL` / `requireConfiguredHostMatch`, idempotent `decommissionInTx` with `nanohost_fenced` guard, and atomic `recordServerAuditEventOnce`.
- `apps/web/src/screens/settings/HostsScreen.tsx`, `tests/support/host/teardown.sh`, `tests/support/golden-path.mjs`, `apps/nanohost/src/session_test_peer.rs`, `docs/cookbooks/nanohost-real-use-host.md`, and operator reference guides: pass explicit `hostId`, require manual `hostId` entry for enrollment, surface `nanohost_host_mismatch` as a non-retryable refusal, and advise retrying sign-out on partial failure.

## Reasoning

Reusing `decommissioned_at`, `deriveEntityId`, and `audit.record` keeps both halves inside existing owners with zero schema churn while closing both the partial-sign-out trap and the unaddressed Host-mutation hazard across Core, Web, CLI scripts, and tests.
