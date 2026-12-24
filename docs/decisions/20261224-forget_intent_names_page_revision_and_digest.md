---
status: Accepted
id: forget_intent_names_page_revision_and_digest
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, unit forget-without-copy-1224: forgetting leaves no copy of the page in a scope that does not own it; the stored intent names page, revision and digest, not the text"
discussion: "Unit forget-without-copy-1224"
supersedes: none
---

# The forget intent names the page, the revision and the digest

## Question

`memory.forget.prepare` stored the full page text in the intent of its approval. That approval lives in a private Assistant Thread in a Workspace store. The text that a person forgets therefore stayed in a scope that does not own the page, and it went along with the backup and the move of that Workspace. What does the stored intent keep, and what happens to an approval that still holds the old shape?

## Options

- Keep the page text in the intent, and leave it out of export. Rejected. The Workspace store, its backup and its move still carry the text.
- Store the page text in the User Memory owner and keep only a reference in the Workspace. Rejected. The confirmation can read the page from the notebook that owns it, under the present right of the person.
- Name the page, the revision and the digest, and read the page from the notebook when the person confirms. Chosen.

## Criteria

Product Vision: personal Memory belongs to the person. Engineering Doctrine D-P4, D-P6 and D-P15. Core anchors A-POL-59. DA-1 and DA-2: no compatibility path; the one deployed instance gets a one-off conversion.

## Choice

- The stored intent of `memory.forget` names the page, the notebook revision and the digest. It does not hold the page text.
- The person still sees the exact page before they confirm. The pending preview reads that page from their own notebook under their present right. The text is not stored with the request, and a completed view does not show it.
- Confirm checks that the current page still has that digest, and refuses when it changed.
- An approval that still holds the old shape, with the page text, is refused. No compatibility path is built.

## Premises

1. The digest of the page bytes is enough to know that the page is still the one that was shown, together with the page identity and the notebook revision.
2. The Workspace export already leaves out `pending_requests`. The Workspace store, a backup of that store, and a move of that Workspace still carry `pending_requests.governed_intent_json`.
3. The one deployed instance needs a one-off conversion of every retained forget intent of the old shape, including finished requests and copies. The records that hold the text today are the `governed_intent_json` of those requests in the Workspace store, and any backup or copy of that store. A finished request keeps its identity and its completed answer. The conversion does not need the deleted page.

## Effects

- `apps/nanocore/src/knowledge/user-memory-service.ts`: the stored intent of `memory.forget` no longer has `content`.
- `apps/nanocore/src/contract/memory-forget-leaves-no-copy.test.ts` owns the behavior.
- A retained forget intent of the old shape, open or finished, fails closed until the one-off conversion.

## Reasoning

The page belongs to the person. A confirmation can name which page was shown without keeping a second copy of its words in the Workspace that asked.
