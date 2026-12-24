---
status: Accepted
id: question_names_the_files_of_its_message
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-24 00:55Z: no objection to the stored field; one step only, a reference to nothing is damage of that Turn, and the Thread that keeps the bytes decides who may read them"
discussion: "Review of 964a98dad by c5d9253c, finding A1"
supersedes: none
---

# The Turn of a question names the files of the message that asked it

## Question

A person sends a message with files to the Knowledge Manager. Core keeps the message in a Turn of the conversation, and the Knowledge Manager answers in a Turn of another Thread. The accepted text of the composer (`legacy:docs/specs/20260831-unified_conversation_composer.md`, Structured Submission) keeps the original bytes as inputs of the receiving Turn. Which Turn has the files?

## Options

- Only the Turn of the conversation. Rejected. The Turn that answers then shows a question without its files.
- Only the Turn of the question. Rejected. Core accepts the message first, and a question that cannot start would leave a message without its files.
- Both, each with its own copy of the bytes. Rejected. One message can have a gigabyte of files.
- Both name the files, and the Turn of the conversation keeps the one copy. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15.

## Choice

- The Turn of the question has the same `fileInputs`. Its record names the Turn that keeps their bytes in `fileInputsTurn`.
- The named Turn always keeps the bytes itself. A record never names a Turn that names another one.
- A backup, a restore and an export need the named Turn, the same list of files in it, and every byte. Anything else is damage of the Turn that names them.

## Premises

1. The Thread of a question has no more readers than the conversation that asked, so naming the files there tells nobody anything new.
2. Core never removes one Turn of a Workspace alone, so the Turn that keeps the bytes stays as long as the one that names it.

## Effects

- Retained format, one optional additive field in the record of a Turn: `fileInputsTurn` with `threadId` and `id`. Without it the bytes lie beside the Turn itself, as before. `docs/core/retained-format-register.json`, "Files of a message", lists it.
- `apps/nanocore/src/conversation/files-with-a-message.contract.test.ts` owns the behavior.

## Reasoning

The reference says a fact that the history has anyway: the question is the message of that other Turn. It costs no second copy and leaves the acceptance of a message in one write.
