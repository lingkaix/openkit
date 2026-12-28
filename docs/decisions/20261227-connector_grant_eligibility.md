---
status: Accepted
id: connector_grant_eligibility
date: "2026-12-27"
level: L1
decider: LINE-M under the approved Server connector grant design
ruling: "ENG-ACTION-REGISTRY-1219, LINE-M 1313d984, f85c92fa and 94fe9aa8"
discussion: "Server connector review, publication and Worker approval of 27 December"
supersedes: none
---

# Check the selected grant again at publication and approval

## Question

How can the Server show an administrator which Vault field a connector uses and keep a completed revocation effective between review, selection, approval and use?

## Options

The header name could describe many different fields. Relying on the selection check made before publication left time for revocation to complete. Waiting for delivery to check again allowed a person to approve a request whose authority had ended. Opening a credential during preview would expose its value outside the delivery path.

## Criteria

Engineering Doctrine D-P6 and D-P15, A-VLT-3, A-VLT-13, A-VLT-32, A-VLT-33 and A-POL-104 apply.

## Choice

Use the existing Vault capability calculation and the Vault metadata check for the exact Connection and audience. Read every enabled audience in the same Core transaction at one instant before publishing. Use the same metadata check on the captured selection before allowing a grant. Keep the Vault claim and its version check at use.

## Premises

1. Supply and Server Vault writes run through the Core writer. A metadata read reserves no credential.
2. A Connection may need no secret. A missing grant may also leave the field unknown. The review already reports eligibility and its reason separately.
3. The approved connector version and binding revision distinguish a fresh selection from the waiting one.

## Effects

- NanoCore `action.connector-check.usableGrants[].field` names the verified Vault field. It reads `none` when no field is proved or required. The existing eligibility, reason and authorized identifiers distinguish those outcomes.
- `administration.connector-select` checks current grants at admission and publication. A completed intervening revocation prevents publication without advancing the revision or changing the binding. Completed replay retains its own result.
- `approval.respond` requires a current selection and grant for a credentialed Server connector before affirmative approval. Denial remains available. The Gateway checks the selected version again at use.
- `contract/connector-grant-use.test.ts`, `storage/server-connector-lookup.test.ts` and `contract/worker-connector-delivery.test.ts` cover the public metadata, publication order, waiting approval and lost replies. No retained shape or public schema changes.

## Reasoning

The storage writer orders publication with withdrawal. A later decision or delivery needs its own current evidence because authority can change after publication.
