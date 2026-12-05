# Repository Test Guidelines

Read `README.md` first. This file holds only rules for repository-level tests. Root `AGENTS.md` (section V) and `docs/roles/test-author.md` hold the general test rules.

## Rules

- Do not repeat L0 corpus validation in root unit tests.
- Keep shared support limited to behavior with current cross-package consumers.
- Keep Story Runner policy tests focused on default-off and prerequisite gates, shared safety support, and validation before runner-owned external effects.
