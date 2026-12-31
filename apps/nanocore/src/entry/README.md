# Entry

This directory is the public entry of NanoCore for health, search, attention, and outside agents. It owns the `/mcp` routes, the search of a Workspace, and the list of what waits for a person.

## Entry files

- `attention.ts` reads what waits for a person.
- `app-search.ts` searches a Workspace. It implements `app.search`. `../composition/entry.ts` passes the search sources into that operation.
- `remote-mcp-routes.ts` serves `/mcp`.
- `service-routes.ts` serves `/health`, `/api/health` and `/api/meta`. It does not serve search.

Read the [source guide](../README.md) first.
