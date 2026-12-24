---
status: Accepted
id: forget_preview_reads_the_page
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, review2-forget-without-copy-c994173a4: the pending preview shows the page from the owner notebook, and every retained old forget intent is in the conversion"
discussion: "review2-forget-without-copy-c994173a4 A1 and B2"
supersedes: none
---

# The forget preview reads the page, and every old intent is converted

## Question

The stored forget intent no longer holds the page text. The person must still see the exact page before they confirm. Which view shows that page, and which retained records of the old shape need the one-off conversion?

## Options

- Show only the digest in the preview. Rejected. The person cannot see what will be removed.
- Store the page text again so the preview can show it. Rejected. That puts the text back in a Workspace store.
- Read the page from the owner notebook for the pending preview, and convert every retained old intent. Chosen.

## Criteria

Product Vision: personal Memory belongs to the person. Core anchors A-POL-59. The archived personal memory rule requires the removed content in the confirmation. DA-1 and DA-2: no compatibility path.

## Choice

- The pending preview reads the page from the owner notebook, for the current authorized owner, from the exact revision and digest. The text is not stored.
- A grant is refused when that preview is unavailable.
- A completed view does not show the page text.
- Every retained forget intent of the old shape, open or finished, and every copy of it, is in the one-off conversion. A finished request keeps its identity and its completed answer. The conversion does not need the deleted page.

## Premises

1. The notebook that owns the page can supply the bytes while the request is pending.
2. Parsing a retained intent happens before a finished request is replayed, so a finished old intent also fails closed until it is converted.

## Effects

- `apps/nanocore/src/approval-effect.ts` reads the page for a pending forget preview.
- `apps/nanocore/src/contract/memory-forget-leaves-no-copy.test.ts` checks the preview before the grant.
- The accepted record `20261224-forget_intent_names_page_revision_and_digest.md` stays as it was landed.

## Reasoning

The page belongs to the person. The confirmation can show it without keeping a second copy in the Workspace that asked.
