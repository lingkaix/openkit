---
status: Accepted
id: light_app_meaning_leaves_other_owners
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 gap row 57
ruling: "A Server page and a raw Source stay unavailable on kernel.apps.get. The operation resolves a Workspace page and a Workspace Skill."
discussion: "Review of 0fcaaaba4 by a7ef53db, finding C1. The repair already landed this behavior."
supersedes: none
---

# A Light App shows a Workspace pin, and leaves a Server page and a raw Source unread

## Question

`kernel.apps.get` shows the text a Light App pins. v0.2.0-rc.4 also resolved a Server page and a raw Source, in `resolveKnowledgeMeaningReference`. The repair of gap row 57 does not. Does this operation read those two, or do they stay unavailable?

## Options

- Resolve a Server page and a raw Source by opening the owner database and reading the stored original, as v0.2.0-rc.4 did. Rejected. That path reads the server notebook and the original bytes of a Source. This operation does not own either, and a meaning pin must not become a lease of those bytes.
- Resolve a Workspace page, when this reader may read what it came from, and a Workspace Skill. Leave a Server page, a raw Source, and any other owner unavailable. Chosen.

## Criteria

A missing or unreadable pin stays unavailable and does not block the App (A-GEN-4). Gap row 57 restores the meaning text of a Light App. It does not restore Server Knowledge or the original bytes of a Source.

## Choice

- `kernel.apps.get` returns the text of a pinned Workspace page when this reader may read its origin, and the text of a pinned Workspace Skill.
- A Server page, a raw Source, a page of another owner, and a pin that is missing or closed stay `unavailable`. The App records still return.
- No new operation and no stored field.

## Premises

1. v0.2.0-rc.4 resolved a Server page and a raw Source by opening the workspace database or the server notebook and reading the stored original. The same function refused to turn a Worker read grant into a lease of those original bytes.
2. The landed repair reads a Workspace page through the file worker and the notebook reader, and a Workspace Skill through the catalog. It does not open the server notebook or a Source original.

## Effects

- `apps/nanocore/src/generative-kernel/meaning.ts` leaves a Server page and a raw Source unavailable.
- The contract shows an available Workspace pin, a missing pin, and a pin whose origin is closed to this reader.
- Review of `0fcaaaba4`, finding C1, is closed by this record.

## Reasoning

The row asks for the text a person pinned from the Workspace. Server Knowledge and the original bytes of a Source are other owners. Reading them here would hand out a text this operation does not own. Leaving them unavailable keeps the App readable. Restoring either one would be a later decision.
