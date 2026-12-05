# Cookbooks

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Use `mise` to install, pin, and manage the runtimes and developer tools that a cookbook depends on. Keep managed tool versions in the `mise.toml` of that scope. That file is the source of truth.
- Run cookbook commands as bare commands. Root `AGENTS.md` TC-2 owns how the pinned toolchain reaches `PATH`. Do not reintroduce a per-command `mise exec --` prefix: it is a no-op whenever the toolchain is already resolvable, so it trains agents to treat it as optional while silently permitting the wrong runtime when it is not.
- When you add or update a cookbook, keep the index in `README.md` current.
