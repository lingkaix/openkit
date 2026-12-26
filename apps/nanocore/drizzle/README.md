# Database Journals

This directory holds the SQL that creates and changes the databases of NanoCore. `core`, `user`, `workspace`, `app`, and `services/server-knowledge` each have their own numbered SQL files and a `meta/_journal.json`; `extensions/nanohost` is described in [its own guide](extensions/nanohost/README.md). Core applies a journal with the Drizzle migrator for SQLite (`src/storage/migrate.ts`). It checks the recorded migrations of a database before it uses that database, and it refuses a history that it does not know. Every journal keeps `idx` in sequence, the tag number equal to `idx`, and `when` strictly increasing, so that two branches that each extend one journal order their entries when they land: `scripts/check-migration-journals.mjs` enforces it in `check:repo` over every journal folder found by listing, and the release preflight holds the same rule from the same source.

`core`, `user`, and `workspace` share a single folded `0000_baseline.sql` reset (last reset before v0.2.0) alongside `services/server-knowledge/0000_baseline.sql`. Every subsequent schema change in every scope is an appended numbered migration file. An earlier prerelease Data Root or Workspace backup is not migrated in place: Core refuses it before writing. A database of a Light App also names its kernel format, and Core opens only format 1.

## Change a schema

Add one new SQL file to each scope that changes. Never edit a file that a release has shipped. Use the Kit configuration of the scope with `--custom`:

```bash
pnpm --filter @openkit/nanocore exec drizzle-kit generate --custom --config drizzle.config.ts --name <tag>
pnpm --filter @openkit/nanocore exec drizzle-kit generate --custom --config drizzle.user.config.ts --name <tag>
pnpm --filter @openkit/nanocore exec drizzle-kit generate --custom --config drizzle.workspace.config.ts --name <tag>
pnpm --filter @openkit/nanocore exec drizzle-kit generate --custom --config drizzle.server-knowledge.config.ts --name <tag>
pnpm --filter @openkit/nanocore exec drizzle-kit generate --custom --config drizzle.app.config.ts --name <tag>
```

`drizzle.config.ts` is the Core scope. Replace the placeholder with the SQL. Write it by hand, because the triggers and the partial indexes cannot be generated, and because [the TypeScript tables](../src/storage/schema/README.md) mix the scopes: never run `generate` against `src/storage/schema` without `--custom`. Then change the TypeScript tables to match.

A new table in a Workspace also needs an owner that copies, restores and exports it; see [Copies of a Workspace](../src/storage/README.md#copies-of-a-workspace).
