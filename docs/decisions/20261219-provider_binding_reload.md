---
status: Accepted
id: provider_binding_reload
date: "2026-12-19"
level: L1
decider: primary (SUPERVISOR)
ruling: CONFIG-HOT-RELOAD-1219, applying the engineer's 2026-11-18 running configuration ruling
discussion: "Issue #893 and CONFIG-HOT-RELOAD-1219 on 2026-12-19"
supersedes: none
---

# Publish a ready Provider binding on reload

## Question

Can a new Provider key reference or subscription slot serve the next admitted call without interrupting a running Turn?

## Options

1. Restart NanoCore for each changed Provider binding. Rejected: the Gateway already captures the installed registry per call.
2. Trust any syntactically valid reference. Rejected: a saved reference can precede the replacement key or point at another kind of material.
3. Check the replacement through its supply owner before publishing the existing registry, model catalog and Gateway bundle.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P8 and D-P15.

## Choice

Option 3. A staged key uses the same server reference and inventory match as exact key revocation. A subscription uses the existing availability check for its exact family and slot. Removing a key profile waits for its reference to be inactive. Removing a subscription profile leaves the independent slot alone.

## Premises

PBR-1: Gateway admission captures the registry, not a mutable profile handle. PBR-2: Vault revocation and profile file deletion remain separate effects. The previous removal test assumed an unconditional restart. The activation tests use the actual supply owner, keep the checks on retained references and preserve the unavailable Gateway member.

## Effects

The Provider configuration identity cases starting at apps/nanocore/src/provider-profile-delete.test.ts:201 cover runtime.validate and runtime.reload planning for the providers member. They exercise the handover condition in the archived NanoCore configuration identity contract (legacy-docs-20261205, 20260628-nanocore_config_identity_contract.md:134). The existing hold remains when supply cannot be proved. No stored format, deletion order, same-reference rotation or revocation check changes.

## Reasoning

Staging a replacement against the saved profile is distinct from publishing it for new calls. Rechecking the supply at publication keeps an unready successor out of the installed registry. No admitted call is redirected to a new reference.
