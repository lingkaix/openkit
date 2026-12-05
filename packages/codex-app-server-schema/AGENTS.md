# Codex App Server Schema Package

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Keep this package limited to externally generated Codex app-server schema artifacts and snapshot metadata. It is a read-only external boundary snapshot: add no OpenKit `UI <-> Core` schemas (they belong in `@openkit/protocol`) and no NanoCore adapter business logic.
- Refresh snapshots only through explicit maintenance work with a reviewed schema diff.
- Keep `metadata.json` in sync with the generated files, per-file checksums, consumed implementation values, consumed-surface dispositions, and the generator command.
