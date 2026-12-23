---
status: Accepted
id: host_proof_of_removed_volume
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "T2-HOST-PURGE-1222; review2-n2-902a53aa8 A1"
discussion: "CLEAN-BASE-1222, unit T2-HOST-PURGE-1222"
supersedes: none
---

# The Host keeps the proof of a Volume that it removed

## Question

The Host answered `purged` also when it only did not find a Volume, so Core could record a deletion that nobody did. A repeat of a real removal must still be `purged`, also after a restart. What can the Host read to tell the two apart?

## Options

- Use the receipt store of the Host. Rejected. Its keys and its retirement belong to the Create and Stop of a Sandbox, and a Volume outlives every Sandbox.
- Keep the empty tomb directory as the proof. Rejected. A tomb means that a removal is not finished, and four readers depend on that meaning.
- Write a new record beside the tomb. Rejected. It adds a format, and a stop between the two writes needs its own rule.
- Move the identity file of the Volume out of the tomb when all bytes are gone. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15; lifecycle edges V7 and V8.

## Choice

One rename turns the identity of the Volume into the proof of its removal, for its exact storage reference and generation. An absent Volume without this proof, or a Volume whose identity cannot be read, is `unknown`. The Host keeps the newest 1,024 proofs and drops the oldest one before it makes another. It does not attach a storage reference again while it has its proof.

## Premises

1. Core asks for the result of a deletion only until the deadline of that deletion, which is five minutes. A dropped proof gives `unknown`, never a false `purged`.
2. Core retires a storage reference with its deletion and does not use it again (V7).

## Effects

- `docs/core/retained-format-register.json`: adds the family "NanoHost proof of a removed Worker Volume".

## Reasoning

The identity file already holds the key, its reader and its checks. A rename is one step, so a stop leaves either a tomb with its identity, which the repeat finishes, or the proof.
