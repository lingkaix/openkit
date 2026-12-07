---
status: Accepted
id: nanohost_enrollment_deployment_identity
date: "2026-12-07"
level: L1
decider: engineer
ruling: "i1055 engineer brief"
discussion: "https://github.com/lingkaix/openkit/issues/1055"
supersedes: none
---
# NanoHost Enrollment Deployment Identity

## Question

Which value supplies the deployment ID when NanoCore enrolls NanoHost?

## Options

- Use the deployment ID from the Data Root. Allow the App configuration to assert the same value. Chosen.
- Require the operator to copy the Data Root ID into the App configuration. Rejected because the App can read its own Data Root.
- Remove the deployment ID from the NanoHost service inputs. Rejected because NanoHost uses it to select the credential slot before it connects to NanoCore.

## Criteria

- Root `AGENTS.md` DA-4 requires validation at the entry boundary and an error that names the owner.
- The Data Root marker owns the deployment ID.
- A conflicting assertion must fail before enrollment writes a slot file, identity, Token, or audit event.
- Enrollment with a matching or omitted assertion must still admit Native transport after App restart.

## Choice

Use the ID from `DATA_ROOT/server/layout.json` for enrollment. The App configuration may omit `nanohost.deploymentId` or assert the exact ID. A conflicting assertion returns HTTP 409 with `nanohost_deployment_id_mismatch`. The operator gets the required NanoHost service input from the Data Root marker.

## Premises

- The Data Root already supplies the deployment ID to the Native restart fence.
- NanoHost uses the deployment ID before the first Native connection.

## Effects

- `packages/config-schema/src/server.ts`: `OpenKitNanoHostConfigSchema.deploymentId` becomes optional in v1.
- `apps/nanocore/src/auth/nanohost-operations.ts`: `nanohost.enroll` checks the assertion and uses the canonical ID before slot delivery.
- Existing Data Root records, Native enrollment records, the slot format and the Vault epoch fence keep their current representation.

## Reasoning

A fresh App can start with the full NanoHost configuration before the first deployment ID exists. Once startup creates the Data Root marker, the App can use it directly. A mismatched assertion stops enrollment before the mismatch can enter retained state.
