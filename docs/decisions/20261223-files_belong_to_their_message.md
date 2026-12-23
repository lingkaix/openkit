---
status: Accepted
id: files_belong_to_their_message
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, brief files-with-a-message-1223 and approval of its plan"
discussion: "capability-gaps-1223, row 4"
supersedes: none
---

# The files of a message are stored with it, as one step, and its reader gets every one of them

## Question

A person drops files into the composer and sends them. The clean base refused each such message. Where do the bytes go, when do they become a part of the message, and what do the Assistant and a Worker get of them?

## Options

- Store each file as an Artifact and let the message point to them. Rejected. An Artifact is a work product that the Workspace lists, reviews and versions. A file that a person shows once is none of that, and a refused message would leave Artifacts that nobody asked for.
- Store the message first and add its files. Rejected. A cut connection would leave a message without its files, and a reader could start before they are there.
- Copy each file in the transaction that stores the message. Rejected. A message can have 10,000 files, and every other write of the server would wait for them.
- Receive and verify all files in private, make them durable, and move their directory in the transaction that stores the message. Chosen.
- Refuse a Worker start when the beginnings of all text files do not fit into its context. Rejected. The message is accepted by then, and the Worker can open a file without a beginning in its Context Package.
- Tell the Assistant only how many files there are, as v0.2.0-rc.4 did. Rejected. It has no Tool that reads such a file, so it could not answer about it.

## Criteria

Engineering Doctrine D-P2, D-P8 and D-P15. `A-POL-53` for what may leave a private conversation.

## Choice

The Turn that gets the message names the files in `fileInputs`, and their bytes lie at `threads/<thread>/turns/<turn>/inputs/<place in the list>/payload` in the files of the Workspace, where v0.2.0-rc.4 kept them. The Turn in a conversation that only shows where the work went names no files.

Core checks everything about a message before it stores the first byte of a file, and again after the last one. A message that needs the confirmation of `A-POL-53` is refused before its files are sent. A repeat of an accepted message needs no bytes.

An accepted message has all its files, exact and durable. A refused, cut or wrong transfer leaves no Turn, no message and no file. When Core stops during a transfer, the next start removes what arrived. A write can also fail between the move of the files and its commit. No reader takes such files for files of a message, and the same request replaces them. They enter no export and no backup: Core removes them when it starts and before each copy of the Workspace, while nobody writes. It removes them, and does not only skip them, because the deletion of a Workspace refuses a file that the last copy does not name.

Core removes only files of a Turn that the history does not know: no Turn and no entry has this Turn ID. When the history knows the Turn, every file stays, also one that the Turn does not name. All files of a Turn move at once, so such a file shows a damaged record, and it can be the only original.

A Worker gets each file as an original beside its Context Package, with the beginning of a text file to read first as long as the package has room. An Agent that may work for a Thread but not read it gets the files too, because they are a part of the message. The Assistant gets the text of the files up to one limit for the whole question, and the names of the others.

A backup and an export are refused when a file of a message is missing or changed.

## Premises

1. A Turn ID comes from the request that creates it, so no other message can have the same directory.
2. The files are durable before the transaction begins. To move them costs one rename, however many there are.

## Effects

- `docs/core/retained-format-register.json`: the family "Files of a message" is new. The family "Worker Context Packages and their delivery records" gets the source kind `turn-input`, as v0.2.0-rc.4 wrote it.
- `apps/nanocore/src/conversation/files-with-a-message.contract.test.ts`: owns what becomes of files that a person sends with a message.

## Reasoning

The files are what the person says, as the words are. So they have the same owner, the same readers and the same moment of acceptance as the words, and no state of their own that somebody would have to repair.
