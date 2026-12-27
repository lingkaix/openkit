---
status: Accepted
id: worker_environment_maintenance
date: "2026-12-26"
level: L2
decider: engineer
ruling: ENG-UPGRADE-OPS-AGENT-1225; stored forms under ENG-FORMAT-GRANT-020-1224 with independent GPT review
discussion: "Engineer direction of 2026-12-25 on routine Worker image selection for an App release"
supersedes: "The Token grant, maintenance-grant-set, allowed sources and premise A-2 of docs/decisions/20261221-worker_environment_contract_v2.md"
---

# Let Server Policy authorize the Worker image paired with the App

## Question

How can an administrator let Core select a new distribution image for one Agent without repeating activation at each release or losing control of a rollback?

## Options

- Add a Token grant and `worker-environment.maintenance-grant-set`. Rejected because Server Policy already owns the permission, its author and its lifetime.
- Select the paired image for every Agent. Rejected because the publisher does not control an owner's image or decision to go back.
- Use one human-authored Server permission per target and remember which platform images the Agent has used. Chosen.

## Criteria

Product Vision §9.1, Engineering Doctrine D-P4, D-P5, D-P6 and D-P15, and A-POL-93.

## Choice

An administrator can authorize the selection of the distribution Worker image paired with the installed App for an exact Agent. Core acts for that person only while the permission and the person's right to activate remain in force. Custom and third-party images continue to require human `worker-environment.prepare` and `worker-environment.activate`.

The selection keeps the admitted defaults and storage layout and does not replace a running Worker. Recording the previous and new platform digests keeps a human rollback in effect across starts. The grant does not authorize a second selection of the same digest.

## Premises

A-1. An App can carry the Worker index and platform digests after the build has checked the matching input consumption of each shipped adapter on each platform.

A-2. A Host settlement and its Core acquisition request identify the source of an activated image even when the Agent file now names only a digest.

## Effects

- `packages/protocol/src/models/policy-v1.ts` adds `worker-environment-maintenance` to `PolicyGrantV1Schema`, not the Workspace subset. `apps/nanocore/src/policy/statements.ts` limits the subject, action, target and lifetime. `worker-environment.maintenance-apply` names the permission's action, not a public operation.
- `containers/worker-runtimes/smoke.sh` and `scripts/release-candidate.mjs` check the correlated `input.consumed` and bind the App build to the exact Worker smoke passes.
- `docs/core/retained-format-register.json` records the Server grant, the `execution.worker_image_selected:` keys and the responsible system actor in permission decisions and Audit events.
- `docs/core/module-map.json` names `apps/nanocore/src/diagnostics/setup.ts` as the diagnostics entry where Worker image selection reports a notice for the admitted Agent.
- `apps/nanocore/src/worker-environments/` owns the selection and its history. `scripts/host-worker-update/update-components.mjs` no longer requires another activation for each update.

## Reasoning

The permission follows the existing human-authored Policy model. The distribution supplies the image identity, not authority. The selection record distinguishes an image that is new to the Agent from one that a person chose to leave.
