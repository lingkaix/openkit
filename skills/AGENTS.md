# OpenKit Skills

Read `README.md` first. This file contains only local agent execution rules for OpenKit-authored Skills.

## Local Agent Rules

- Keep one independently packaged operations Skill at `skills/openkit-ops/` with its generated administrator CLI under its owning clause (`legacy:docs/specs/20260910-agent_operator_skill.md`). Ordinary product work uses remote MCP or Web. Host operations stay outside the CLI; do not create developer, self-improvement, setup-only, or loop-only variants.
- Do not reintroduce the deleted user-facing stdio MCP package, setup-only, loop-only, developer, or self-improvement Skill variants. This does not prohibit the accepted remote MCP endpoint owned by Remote MCP Interface (`legacy:docs/specs/20261002-remote_mcp_interface.md`).
- Keep the Skill folder minimal: `SKILL.md` is required, the CLI entrypoint belongs under `scripts/`, and detailed guidance belongs in directly linked one-level `references/`; do not add a README or nested reference chain inside the Skill folder.
- Keep `SKILL.md` as a concise operator router rather than copying the complete capability catalog into context.
- Keep the bundled CLI thin, deterministic, JSON-only, and limited to the transport-neutral operation catalog over public NanoCore contracts.
- Keep worker-side MCP capability supply out of the Skill and do not restore the deleted user-facing stdio MCP transport. This does not prohibit the accepted remote MCP endpoint owned by Remote MCP Interface (`legacy:docs/specs/20261002-remote_mcp_interface.md`).
- Do not teach agents to bypass NanoCore public APIs, Goal Mode, Action Center, approval gates, review gates, repository diagnostics, credential safeguards, or human decisions.
- Keep Skill entrypoints in English.
- `skills/openkit-ops/references/*.<lang>.md` holds operator and end-user instructions for the built product. Agent Operator Skill (`legacy:docs/specs/20260910-agent_operator_skill.md`) owns their distribution, and `docs/manual/README.md` is a pointer only. A reference carries no behavioral authority and no copy of a procedure that another owner holds.
- Name every reference page `.en.md` or `.zh.md`. The `.en.md` page is canonical, and a translation needs its `.en.md` regular-file sibling. To add a language, extend the suffix set in `scripts/validate-doc-model.mjs`; do not add a document type. Do not add a loose root `.zh.md` tombstone.
- A reference addresses release operators. A difference from running behavior or from an archived accepted clause (root `AGENTS.md` DM-8) is a live defect in the reference; check it against running behavior. When a translation and the English page differ, the English page wins.
- In a packaged reference, link a required installed file by a sibling link and optional source authority by a public repository URL. An executable source-build procedure gets the checkout before it names a checkout-relative path.
- Validate Skill metadata with the skill-creator quick validator when the local Python environment supports its dependencies.
