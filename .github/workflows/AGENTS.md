# Workflow Guidelines

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Keep pull request CI lightweight.
- Do not add ordinary branch-push CI by default.
- Keep version-tag CI focused on the release gate: L0-L3 and L5.
- Keep L4 Web e2e manual unless release policy changes.
- Keep L6 story acceptance manual unless release policy changes.
- Do not wire real-provider, real-Codex, subscription-auth, or quota-consuming tests into default CI. A default job that consumes quota stays disallowed even when its workflow permissions are valid.
- Retire one of these limits only when an existing workflow check rejects the corresponding wrong trigger or job (root `AGENTS.md` P-30); K-3's checks cover permissions, admission, and publication inputs, not this job policy.
