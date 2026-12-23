---
status: Accepted
id: instruction_obligation
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222
ruling: "CLEAN-BASE-1222, ruling on the home of the input obligation (CR-STEER-ACK-1223)"
discussion: "CLEAN-BASE-1222, instructions to a running Worker (task.steer)"
supersedes: none
---

# The execution attempt keeps what it still owes an instruction

## Question

Core has to hold the obligation of an instruction until the Worker processed exactly this input. The message Item already keeps the answer to the person and the report of the Worker, and the end of the Turn seals it. Where does the obligation live, and what ends it?

## Options

- Keep it on the message Item. Rejected. The proof can come after the Item is sealed, and a complete Item does not change. An answer to a person and an obligation of Core are also two different facts.
- Use the operation journal of an earlier design. Rejected. It has no caller, and it would be a second place for the state of an attempt.
- Add a table for inputs. Rejected. Each input belongs to one attempt, has the same life, and is only read with it.
- Keep it with the attempt that the instruction went to, in the Core database. Chosen.

For the evidence:

- Count `accepted` from the native runtime. Rejected. It says that the runtime took the text in, and the runtime can still drop it.
- Compare the text. Rejected. A person can send the same words twice.
- Put a mark of the submission at the end of the text, as for the outcomes that a Turn delivers, and let the Worker report the bytes that its native work processes. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. Core anchors A-FLT-75 and A-FLT-76.

## Choice

- `scheduler_execution_attempts.input_obligations_json` holds one entry for each instruction: the Item, the request, the Turn, the digest of the exact bytes, the command and its place in the order of the Harness instance, and the evidence.
- The entry is stored before the command leaves Core. The same entry again changes nothing, and other content under its Item is a conflict.
- An entry ends with `consumed`, when the Worker reports `input.consumed` with the submission and the digest of exactly this input, or with `not-delivered`, when Core never sent the command or the Worker refused it. `consumed` outweighs `not-delivered`, and nothing replaces it.
- The evidence is stored before Core answers the Worker. A report that names no known instruction, or other bytes, is refused with `recovery_required`.
- The end of the Turn or of the attempt leaves an open entry open. The abandonment of the attempt names it as the missing handoff `worker-instructions:<attempt>`, and does not end it.
- The Worker gets the text with the line `OpenKit submission <SHA-256 of the Item ID>` at its end. The message Item keeps the words of the person.

## Premises

- Only an attempt that is open sends an instruction to its Worker.
- The inference requests of the native work pass through the Worker software, which sees the exact text that is processed.

## Effects

- Core database: forward migration `0004_attempt_input_obligations`, one nullable column.
- [Retained format register](../core/retained-format-register.json): the new family Instructions that an execution attempt still owes; the family Native migration journals; the digest of `steerDelivery` in the family Item revisions and stream events.
- Worker protocol, `turn.steer`: the text may have 128 bytes more than a person may write. `input.consumed` also reports instructions.
- App API operation `administration.cleanup-read`: the missing handoffs of the Turn can name `worker-instructions:<attempt>`.
- An open obligation has no decision of a person that settles it. No owner has named who may decide that, so the form is left out.

## Reasoning

The attempt already decides whether a Worker is still owed something, it is in the store that survives the end of the Turn, and the release of its resources reads it. The mark makes the evidence exact without a new message between Core and the Worker.
