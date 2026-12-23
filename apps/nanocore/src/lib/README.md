# Library

This directory contains small app-local helpers with no production ownership beyond their named concern. New behavior belongs with its concrete owner; do not expand this directory with new general helpers.

## File Map

- `automation-store.ts` sends automation definition and history requests to the selected Workspace Worker.
- `recurring-cadence.ts` computes recurring-schedule coverage and successors over the retained cadence formats.
- `artifact-reference-id.ts` derives the stable Item identity of one Artifact and communicating Turn.
- `store-errors.ts` holds the shared record-absence error classes.

## Verification

Run the nearest tests of the consumers affected by a change, followed by the package gates in the NanoCore source guide.
