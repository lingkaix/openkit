# Core Docs

Read `README.md` first. This file holds only the rules that apply under this path. Root `AGENTS.md` DM-4 limits Core content.

## Local Agent Rules

- Keep one aspect per document, conceptual and implementation-neutral. No size limit applies; before you add a statement, apply the keep test and the placement table in `README.md`.
- Before you edit a core document, find the aspect that owns the terms you change in the README term index.
- Define each canonical concept in exactly one owner document. Other core documents may project that concept into their aspect, but they must not redefine it. Replace a duplicated concept definition with a cross-reference to the canonical owner and keep only the aspect-specific projection.
- Keep or add an explicit owns / does-not-own boundary near the top of each aspect file when you make a substantial edit.
- Keep the content that the README aspect file standard requires: purpose, owns and does-not-own boundary, principles, owned terms, promises and invariants as anchors, and links to the neighboring owners.
- Do not add `Open Points`, `Open Questions`, or `Related Specs` sections, or references to archived specifications or change records, to core documents. Resolve stable decisions directly in core text; move unresolved or implementation-facing questions to structured contracts, GitHub issues, or uncommitted working space.
- Keep product-level mission, positioning, audience, and broad product direction in `docs/product-vision.md`; core aspect files contain module-level principles only.
- When an archived accepted clause or a structured contract carries durable semantics, update the owning core aspect or record why the idea stays outside Core.
- Promote an idea into this folder only after the concept is clear enough to become part of the core model. Do not add implementation-specific fields before the abstract model is agreed. Prefer additive, versionable concepts. Keep adapter-native details out of core docs unless they are examples clearly marked as non-normative.
- Use README-defined requirement keywords when a sentence expresses a stable requirement.
- Do not add, remove, split, or merge core aspect documents without updating the README required aspect set, term index, and reading order.
- Keep knowledge and Worker continuity in separate aspects. Knowledge and personal Memory are reusable scope-owned understanding and learning; Worker continuity is runtime continuity.
- Keep policy and sandbox in separate documents. Policy is governance, authorization and decision semantics; sandbox is execution isolation and runtime environment design.
