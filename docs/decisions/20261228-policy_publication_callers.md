---
status: Accepted
id: policy_publication_callers
date: "2026-12-28"
level: L1
decider: LINE-M
ruling: "ENG-POLICY-ONE-TRUTH-1228 (65ee8ea1), ENG-FORMAT-OCP-1228 (00dd828a), LINE-M m2-authority-1227 R1 implementation release (1d634a33)"
discussion: "sprint-c-converge-1228.md, sprint-c-joined-verdict-1228.md, sprint-c-history-interface-1228.md"
supersedes: "None"
---

# Bind Policy callers to the original review

## Question

How can a caller apply the exact reviewed change and recover a lost result without treating bootstrap files, an unrelated approval or a new preview as authority?

## Options

- Refresh the preview at publication. The same historical head can exist in another installation, so a new preview would discard what the person reviewed.
- Record a separate Configuration result after Policy commits. A lost reply between writes would leave an active revision with no matching result at that entry.
- Use the scoped publication request as the result and verify the original proposal or grant in the target transaction.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, D-P13 and D-P15; A-POL-33–35, A-POL-60–61, A-POL-81–87, A-POL-104, A-PRT-101–107, A-EVO-15–17 and A-FLT-98.

## Choice

LINE-M selected the scoped request and original review. This implements the existing authority decision without a new public operation or a new database format.

## Premises

A-1. The ordered read in `apps/nanocore/src/auth/workspace-membership-worker-read.ts` supplies the active scoped snapshots. `apps/nanocore/src/storage/policy-publication-order.test.ts` illustrates the separation between preparation and the final authority check.

A-2. History owns the original version and origin. A generic artifact does not prove acceptance.

## Effects

- `packages/app-api-schemas/src/administration.ts`: `ValidatedPolicyEditSchema`, `PolicyConfigurationProposalSchema` and the Policy branch of `ConfigurationCandidateArtifactSchema` distinguish original and prepared terms and retain the review digest.
- `apps/nanocore/src/config/configuration-revisions.ts`: the typed publication contract uses the original review and the same semantic input for receipts and retained revision evidence.
- `apps/nanocore/src/policy/resource-policy-requests.ts`: `ResourcePolicyRequestIntentSchema.reviewContextDigest` binds the reviewed Workspace edit. A request without the binding cannot publish.
- `apps/nanocore/src/storage/policy-revisions.contract.test.ts`, `one-permission-decision.contract.test.ts` and `a-new-server-answers-before-any-policy.contract.test.ts`: the cases exercise scoped revisions, their original evidence and the active head instead of bootstrap file drift.

## Reasoning

The transaction that changes the head also owns the durable answer. Checking the original review there prevents a later caller from substituting a different installation or grant. Keeping the authored source through commit lets stopped conversion resume after a failed commit.
