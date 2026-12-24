---
status: Accepted
id: kernel_format_upgrade_stays_reserved
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222 unit 8 review, 12-24T16:18Z"
discussion: "CLEAN-BASE-1222 canary operation-descriptions-1224 OD1; unit 8 review"
supersedes: none
---

# The kernel format upgrade stays reserved

## Question

The App API catalog promised that `kernel.format.upgrade` upgraded an older Light App format, while the kernel answered `unsupported_operation` for every input and Web published the operation as live. No earlier format has an admitted migration path in this release. Should the operation be hidden, removed, or stated as reserved?

## Options

- Keep the live upgrade promise. Rejected. The catalog and Web would state a capability that the system does not have.
- Unpublish or retire the operation. Rejected. The typed operation already exists as the future migration seam, and removing its identity would make a later admitted migration invent or repurpose one.
- Keep the operation callable as a reserved operation, state that this release supports no earlier format, and keep Web unpublished as roadmap work. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15. `AGENTS.md` DA-2, Q-5 and the Web rule that a surface ahead of its kernel contract stays unpublished. The retained-format obligation requires retained copies to stay truthful even when the current release cannot read them.

## Choice

- `kernel.format.upgrade` remains a release-coupled operation in the catalog, but it is reserved: its published description states that this release supports no earlier format. Its implementation continues to answer `unsupported_operation` until the owner of an earlier kernel format admits a migration.
- The Web disposition is roadmap work pinned to issue `#1011`, not a live catalog control.
- A retained Light App local recovery snapshot whose kernel format is not current is unreadable in this release. That limit is stated in the retained-format register rather than implied by the implementation.
- The descriptive Light App operation vocabulary may continue to name the operation. That vocabulary grants no authority and does not claim availability.

## Premises

1. The kernel has no supported earlier Light App format in this release, so every upgrade request must fail closed.
2. Full Data Root backup can preserve local recovery snapshots, including copies that a future format decision may make readable or migratable.
3. Kernel-format migration is a possible future owner concern, but no present input can use it.
4. Issue `#1011` is open and covers the deferred Light Apps lifecycle and presentation extension.

## Effects

- `docs/core/retained-format-register.json`, family `Light App local recovery snapshots`, states in `gapOrLimit` that a copy whose kernel format is not current is unreadable in this release and that the reserved upgrade operation supports no earlier format.
- `packages/app-api-schemas/src/light-app-definitions.ts` changes the published description of `kernel.format.upgrade` from an upgrade promise to the reserved truth. The OpenAPI document and generated administrator CLI are regenerated projections of that description.
- `apps/web/src/app/operation-dispositions.ts` keeps the operation unpublished in Web as roadmap issue `#1011`; `apps/nanocore/README.md`, `packages/app-api-schemas/README.md`, and `skills/openkit-ops/references/using-openkit.en.md` state the same limit.
- No operation identity, input, output, route, credential rule, implementation, or typed refusal changes.

## Reasoning

The operation catalog is a public statement of what the system says about itself. A promise of migration would send callers to a path that always refuses, while deleting the operation would erase the seam at which an admitted future migration belongs. Reservation keeps the published contract truthful without pretending that reservation is availability. Web follows the same boundary: until the kernel has a real migration contract, there is no live control to offer.
