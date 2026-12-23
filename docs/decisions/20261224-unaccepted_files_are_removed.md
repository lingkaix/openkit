---
status: Accepted
id: unaccepted_files_are_removed
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, message of 2026-12-23 after the review of db554da01 by c5d9253c: one Turn ID means one place"
discussion: "CLEAN-BASE-1222, unit files-with-a-message, reviews of 9f6ad2095 and db554da01"
supersedes: none
---

# Core removes the files of a message that it did not accept, and one Turn ID means one place

## Question

`files_belong_to_their_message` moves the files of a message to their place just before the write commits. When the write fails, they stay there without a message. Which files are these, and what keeps them out of an export and a backup?

## Options

1. Leave them, because no reader takes them for files of a message. Rejected. An export and a sealed backup would hold content that Core never accepted.
2. Skip them in each copy. Rejected. The deletion of a Workspace refuses a file that the last copy does not name, so one failed write would block it.
3. Remove every file that no Turn names in `fileInputs`. Rejected. A damaged record can lose that list, and the files are then the only originals.
4. Keep one Turn ID for both targets of a request, and compare the Thread of each directory with the one of its Turn. Rejected. Each reader of the files would need that second rule.
5. Remove the files of a Turn that the history does not know, and make the receiving Thread a part of the identity of the Turn. Chosen.

## Criteria

Engineering Doctrine D-P15: Core never removes what can be an original. `A-STO-30` for what a backup holds.

## Choice

Core removes the files of a Turn when no Turn and no entry of the history has this Turn ID. It does this for each Workspace when it starts, and before each copy of a Workspace, while nobody writes. When the history knows the Turn, every file stays, also one that the Turn does not name: all files of a Turn move at once, so such a file shows a damaged record.

The ID of a Turn that a message to a Worker starts comes from the person, the conversation, the request and the Thread that gets the message. So the same request has another Turn ID when the person sends it to another target after a failed attempt. A request whose message Core accepted keeps its one target: a repeat with another one is refused, also when only the Turn is left to show it.

The rest of `files_belong_to_their_message` stays. Its first premise now holds for every message.

## Premises

1. The history of a Workspace knows each accepted Turn by its row or by its entries, and one damaged record does not lose both.
2. No v0.2.0 release candidate stored a Turn ID of this derivation. The clean base made it new.

## Effects

- `docs/core/retained-format-register.json`: `readerBoundary` of the family "Files of a message" says which files Core removes and which ones stay.
- `apps/nanocore/src/conversation/files-with-a-message.contract.test.ts`: owns both rules.

## Reasoning

What Core did not accept must be decidable from the history alone. A Turn ID that can mean two places makes that impossible, and every rule on top of it would only move the doubt.
