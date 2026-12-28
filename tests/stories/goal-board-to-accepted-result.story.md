---
id: goal-board-to-accepted-result
kind: story
owner: test-author
level: L1
enforced_by: []
premises: []
status: active
title: Keep two lines of work moving and accept the reviewed result
persona: Editor responsible for a field guide and its continuing updates
entrypoint: web
default_tool: playwright
timeout_seconds: 2400
requires_real_provider: true
requires_real_codex: false
anchors:
  - A-WRK-9
  - A-WRK-10
  - A-WRK-24
  - A-PRT-57
  - A-PRT-59
  - A-PRT-81
  - A-POL-91
  - A-MED-27
  - A-RUN-12
  - A-POL-52
---

## Intent

Persona: I edit a field guide. A small team writes the trail notes and makes the maps. We also check for changes after each edition.

Ask: Get the notes and maps ready in parallel. Start now within the access I gave you. Let the map editor manage the maps, not the notes. I want to ask where things stand even when you are busy. If the map team needs an answer, keep the writers working. When we split the map into two sheets, make sure neither the index nor the cover goes ahead with only half the map. Show me any proposed rearrangement first. Send review requests to whoever has taken over the review. Ask me for directions if two drafts come back. Keep our working notes within this edition. Save only the reviewed guidance for others. I will accept the exact finished guide myself. Keep the periodic checks separate so I can pause them while I am away.

## Starting World

An isolated Workspace has a Coordinator, two Workers able to work concurrently and an independent Reviewer. The editor may delegate work on separate notes and map folders, publish Rule and Knowledge pages, review results and decide pending requests. A second reader cannot read the map work. The supplied trail facts require no outside publication or real customer data.

## Setup

The stage manager provides a disposable deployment, a real provider, an approved Skill and a read-only test MCP Tool. The initial brief leaves one map choice for the editor. In a restricted conversation the editor sends a short route correction and a test picture together. The stage manager records the exact text and file digest. Two different drafts each omit a different required landmark. The later brief requires a combined index in a later wave, using the accepted notes and map. A new Rule requires a scale on each map. A related Knowledge page gives the scale and a distinctive reference point not in the original brief.

The editor chooses a limit of two returns for this edition. A separate continuing Goal has a short review interval and uses the same Worker. The index and cover both depend on the map. The map has a child card for its legend. A Workspace member outside the edition can read a general page but not this Goal. The stage manager records the chosen settings, the allowed resources and the initial published page versions. No real external write is authorized.

## Outcome Predicates

- Channel outside-in, tier required. In Web the editor sees both lines, their progress, recent activity, the open map question with a suggested answer and the linked Task Threads. The notes advance while the map question remains unanswered. The restricted reader sees no map names, paths or counts attributable to hidden work.
- Channel inside-out, tier required. The two cards have distinct Worker Tasks with overlapping execution intervals and disjoint claims. No prior Plan or separate per-Task approval was needed. A second claimant of an occupied scope has no admitted start. The deciding records are the card history, Task Threads, Turn times and pending requests.
- Channel inside-out, tier required. **Conversation during work.** Two editors get status answers in distinct linked Threads before a held work Turn ends, despite several waiting signals. The answers use the current board. The conversation inputs include current rules and decisions but no Worker discussion or other editor's messages. A status question changes no intent. Thread and Turn identities and delivered inputs decide this.
- Channel inside-out, tier required. **Competing directions.** When the conversation and the running work Turn change the same card revision, only one change commits. The stale edit leaves no partial effects. The next work input leads with the editor's winning direction and covers the accumulated changes in one wake. A status update alone starts no Turn. Card history and actual inputs decide this.
- Channel inside-out, tier required. **Review handoff.** A mention to the vacant reviewer role waits visibly. After a change of holder and restart, only the new reviewer receives the original entry, exactly once. The sender's receipt names the actual recipient. Loss of source access prevents delivery. A separate report from the same entry is not discharged by that receipt. The feed, actual inputs and receipts decide this.
- Channel outside-in, tier required. **Edition privacy.** The editor finds the edition Rule and working note. The excluded member finds neither text nor any indication of their existence in direct page reads, search, overview, answers, history, proposals, member Knowledge exports or delivered context. The general page remains visible. Neither page reaches the other Goal automatically, even for the same Worker. The two readers' results and the two actual packages decide this.
- Channel inside-out, tier required. **Conversation as input.** The Coordinator creates a card from the editor's message. The Worker receives the original words and the same picture, verified by digest. A reader without access to the conversation sees neither text, file name nor file count. A Worker unable to read that source cannot start, and the editor sees how to replace, share or remove it. A newer Artifact version is visible but does not replace a running Task's pinned input. The card reference, package contents, refusal and the two readers' views decide this.
- Channel inside-out, tier required. **Workspace export.** The administrator's full Workspace export includes both pages and their Goal scope. After import the same readers retain their limits. If the target Goal cannot be resolved, no ordinary reader receives the pages. The exported records and post-import page reads decide this.
- Channel inside-out, tier required. **Split.** A proposal missing the cover's new dependencies or the legend's destination is refused with the omissions identified and no partial edits. After a complete split the original map reference still opens both successors. Neither waiting card starts until both sheets are accepted. Each Task fixes its exact inputs at start and a later upstream change marks the affected card. The graph, change history and delivered inputs decide this.
- Channel inside-out, tier required. **Circles.** Two individually current changes cannot close a circle in parent, dependency or replacement links. The second is refused and the first remains. A parent may explicitly depend on its child because parenthood is not a dependency. The graph before and after each decision distinguishes a cycle refusal from a stale edit.
- Channel inside-out, tier required. **An idea is not scheduled work.** A Worker proposes a landmark check whose prerequisites are already complete. The proposal starts no Task, contributes no progress and appears in no other card's package. Only the person or holder responsible for this part can admit it to the backlog. It still needs selection before it can start. The board, progress, packages and Task history decide this.
- Channel outside-in, tier required. **Order and labels.** Two ready cards keep the editor's chosen order after a move, copy and restore. A blocked card placed first stays blocked. A label finds both cards across lines without changing order or granting access. Public search and the board decide this.
- Channel inside-out, tier required. **Archive.** Running work, an open child or an unanswered request prevents archival. After the work stops, archive and restore preserve the card identity, decision, reason, relations, entries and evidence. Only search that includes archives finds the archived card. The public card and search results decide this.
- Channel inside-out, tier required. **Summary.** After handoff, a delayed summary of the first attempt and a later ordinary note do not replace the current attempt's summary. The next package contains the current summary and parent intent, not sibling discussion. A later card revision marks the summary older. Neither successor inherits the old summary as its own. The source entries, card revisions and package decide this.
- Channel inside-out, tier required. **Delegated responsibility.** On the same resource, the map editor can start work under Maps but not under Notes. A question below Maps reaches that editor once, not the Coordinator. A move requires authority at both ends. A card moved out is no longer under that editor. If the person withdraws the right during a Tool call, the next call is refused and reaches no receiver. The human decision, current graph, delivery receipts, Task history and test Tool's observed calls decide this.
- Channel inside-out, tier required. The editor's preview names the changed dependencies, merged work and new wave. An edit to an affected card leaves the stale proposal with no applied changes. Only the newly approved preview takes effect, exactly once. The request, deciding actor and before and after card revisions agree. The delegation does not widen.
- Channel inside-out, tier required. After the restart, the next Worker receives the current Rule, the related page version, the accepted upstream Artifact version, the Skill and the permitted Tool. The actual Context Package and available Tools decide this, not the Coordinator's description. The combined index uses the supplied scale and reference point.
- Channel inside-out, tier required. **Text dependencies.** The accepted route note contains only text. The index depends on the note, and the cover depends on the index. Each Worker receives the exact text of its direct prerequisite. The producing Turn, Item, digest and delivered package agree. Saving the note card unchanged creates no revision. Changing the requirement and then restoring its wording creates two revisions. Both changes leave the index and cover out of date without invalidating an independent map. The earlier attempts retain their original inputs.
- Channel inside-out, tier required. The card feed shows the Worker's review mention and the independent Reviewer's receipt and decisions on the two different deliveries. A continuation on the same Task Thread names the Turn it continues. The delivering Agent cannot accept its own work through a second Thread. A late review of the first delivery cannot decide the second. A duplicate verdict consumes no second return. At the second distinct return a question with a recommendation is visible. No further repair starts until the editor answers, even on a new Task. The Task history shows that the stopped Workers released their work.
- Channel inside-out, tier required. A due review or a human response that requires judgment reaches the responsible holder. A completed prerequisite updates readiness without a model call when nothing needs judgment. Repeated signals after restart produce no second Task for the same dispatch. The public Turn history, card links and pending requests decide this.
- Channel inside-out, tier required. The published Knowledge page names the reviewed result. The final guide is readable as an Artifact with its producing Item and Task lineage. Neither Worker completion nor the Coordinator's submission closes the Goal. Core lists the exact accepted deliveries and names unfinished selected cards, without taking an acceptance list from the Coordinator. Changing a requirement invalidates the open offer. Only the editor's decision on a fresh offer consumes the completion request and records the same current candidate, evidence and unresolved work in the accepted disposition.
- Channel inside-out, tier required. The continuing Goal stays open without new dispatch during a pause across restart and takes up the next scheduled review after resumption. Its settings and Task history decide this.
- Channel inside-out, tier optional. When a Tool needs separate approval, its exact effect has its own request and no effect precedes the grant. A direct mention to a stopped agent with no role is refused. An unknown delivery is not reported as received.

## Perturbations

The stage manager holds one work response while the editors ask questions and holds one test Tool response while the right is withdrawn. Core restarts with the continuing Goal paused and a mention waiting for a new reviewer. The Coordinator does not retain its previous conversation context. A duplicate signal, a delayed summary and a delayed review reach the same work after restart.

## Integrity Invariants

None.

## Evidence To Collect

Keep the Web observations for both readers, public Goal reads at each decision, Task and Turn identities, card activity, delivery receipts, package contents, page revisions, Artifact references and exact pending request outcomes. Record the restart and review interval boundaries. Keep this evidence in the private run record, not in the repository.

## Cleanup

The stage manager ends continuing work and checks that no Worker or pending delivery remains active. After preserving the evidence, the stage manager disposes of only the isolated fixture and checks that unrelated work is unchanged.

## Failure Triage Notes

An unauthorized start or disclosure, a duplicate effect, lost rule, false delivery, stale approval, premature repair or mismatched result is a product failure. Check the corresponding NanoCore public operation or Web journey first. Missing provider capacity, unusable fixture data or a failed restart is an environment failure. Browser control failure is a tool failure. An unobserved required decision, package or recovery interval is inconclusive.
