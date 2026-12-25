---
status: Accepted
id: notebook_edits_versions_and_forgetting
date: "2026-12-25"
level: L2
decider: engineer for the direction, SUPERVISOR as the design channel of the engineer for the words
ruling: "ENG-KNOWLEDGE-DECIDERS-1224, ENG-KNOWLEDGE-PROPOSAL-VERSIONS-1224, ENG-KNOWLEDGE-WRITE-LATEST-1224, ENG-KNOWLEDGE-GIT-FORMAT-1224, ENG-TEMP-NOW-1224"
discussion: "Unit knowledge-git-native-1224: Workspace Knowledge, Server Knowledge and Memory get one model of edits, Proposals and forgotten pages"
supersedes: server_knowledge_head (only that the Core database holds the head and the Proposals of the Server notebook, and the adoption of a notebook of an earlier release; its other choices stay in force); forget_intent_names_page_revision_and_digest; forget_preview_reads_the_page (only for a forget that is asked for from now on; the conversion of old requests stays in force)
---

# A notebook edit names what its author saw, a Proposal has versions, and a forgotten page stays gone

## Question

A notebook refused each edit that did not start from its newest revision, also when somebody had changed an unrelated page. With agents that write often, a person had to decide the same Proposal again after each such change. Forgotten pages of Memory were in a file beside the notebook, forgotten or masked pages of Workspace and Server Knowledge were not built, and Server Knowledge had its state in the Core database. Which revision may an edit start from, what does a person decide about, and where is it recorded that a page is gone?

## Options

- Keep the rule that each edit starts from the newest revision. Rejected. It protects nothing when the two edits change different pages, and it makes a person decide the same text again.
- Merge the lines of two edits of one page. Rejected. The result is a text that nobody wrote or decided.
- Compare the pages that an edit changes between the revision that its author saw and the current revision, and refuse when one of them moved on. Chosen.
- Change a Proposal in place when its author improves it. Rejected. A person could then accept a text that they did not see.
- Give a Proposal ordered versions that never change, and let a decision name one of them. Chosen.
- Record a masked page as a tombstone in Git. Rejected. A restoration of an older revision would undo it.
- Record forgotten and masked pages in the store of the scope that owns the notebook, in the transaction that removes the page from the current revision. Chosen.
- When a restoration cannot read that record, tell the person who restores that forgotten pages can come back, and go on. Rejected. The person who restores is often not the person who forgot.
- When a restoration cannot read that record, bring back masked each page that the live notebook does not show. Chosen. It needs no other state, and only somebody who may take a mask back makes the page readable again.
- Keep the state of Server Knowledge in the Core database. Rejected. Damage of a notebook must not close sign-in and Workspaces, and the three notebooks must not have different rules.

## Criteria

Product Vision: a person decides what the shared memory of a team says, and personal Memory belongs to its person. Engineering Doctrine D-P4, D-P5, D-P6 and D-P15. The Keep Test and the Guarantee Tiers of `docs/core/`.

## Choice

- An edit, a restoration and a reversal name the published revision that they start from. They are refused when a page that they change is not as it was there. A page that was deleted, forgotten, masked or created meanwhile counts as changed.
- A Proposal has versions. A version is one exact candidate on one published base. A decision is about one version, and changed content needs a new version and a new decision.
- Core applies the decided change to the current revision and checks the revision that it publishes. The record of the publication names the decided version and the published revision when they differ.
- A person forgets a page of their own Memory, and that is final. An administrator masks a page of Workspace or Server Knowledge and can take the mask back. Both are one kind of record in the store of the owning scope, and every read asks it. A person forgets directly, without a stored request in a Workspace; a forget that an agent asks for is a Proposal in the store of the person.
- A restoration of a Workspace takes the masks over from the live Workspace. When it cannot read them, the pages that are in doubt come back masked. These are the pages of every revision in the backup, because the history of a notebook shows them too.
- The scope schema lies in the same revision as the pages, and only the decision of a person about the schema changes it. A restoration of a Workspace brings back the schema of its backup with the pages, because the live schema could refuse them.
- Server Knowledge has its own store. Workspace Knowledge, Server Knowledge and Memory use one set of tables and one implementation.

### Known gap

A forgotten or masked page is gone from every read of the notebook, but a conversation that quoted it keeps the quoted text, readable for everybody who may read that conversation. A person cannot remove it there: `A-PRT-20` forbids a command that deletes one Thread, no operation deletes one Item, and an archived Thread stays readable. Only the deletion of the whole Workspace removes the text. Whether a person gets a way to delete a conversation is a decision of the engineer. The open row is `conversation-delete-by-person-1225`. Until then, the confirmation of a forget or a mask says that conversations keep what they quoted.

## Premises

- P-1. A page is the unit that people and agents change and decide about. Two edits of one page are a conflict, also when they change different lines.
- P-2. A Git commit that no published revision names has no effect for a reader.
- P-3. The published revision of the live notebook does not hold a forgotten or masked page, because both are written in one transaction.
- P-4. A restoration of the whole deployment has no live store to ask.

## Effects

- `docs/core/knowledge.md`: the terms Knowledge Proposal and Knowledge Review, A-KNW-4 and A-KNW-14 change; A-KNW-26 to A-KNW-30 are new; the texts about the lifecycle, the scope schema, Proposal Review and masking follow them.
- `docs/core/protocol.md`: A-PRT-104 leaves to the owner of the state what makes a base stale.
- `docs/core/storage.md`: Server Knowledge is an owner of a Server store, and has this one name.
- `docs/core/contract-evolution.md` and `packages/config-schema/src/schema-evolution.ts`: the description of `openkit.knowledge-git-notebook.v1` follows A-KNW-4.
- `docs/core/fault-tolerance.md`: A-FLT-58 names the case that proves it now.

## Reasoning

Each rule here says what a person can rely on: no text is lost without a word, a decision holds for exactly what was shown, and what was forgotten stays forgotten. The mechanism below them is one for all three notebooks, so there is one place to check.
