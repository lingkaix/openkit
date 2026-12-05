# NanoCore

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Local mode may use implicit local identity. Server mode must protect app and Core APIs through the configured auth boundary.
- Core routes follow `packages/protocol`. App API routes follow `@openkit/app-api-schemas`. Do not define Core payload shapes or app read-model schemas in route handlers. Keep `Core <-> Agent` runtime details out of `packages/protocol`, which covers only `UI <-> Core`.
- Treat local agent, OpenShell, worker-control, and gateway integrations as internal runtime adapters behind NanoCore routes and public contracts.
- Keep a complete route-to-runtime flow cohesive and easy to trace. Prefer a larger cohesive file over arbitrary file splitting. Avoid duplicate mappings, and move logic only when the destination is the clear owner.
- Add characterization tests before a refactor that could alter route, stream, Goal Mode, auth, storage, or worker behavior. Preserve existing behavior during cleanup.
- When a change needs a protocol change, update `packages/protocol` first, then this server, then `apps/web`. Update and commit each package separately in that sequence so the history stays linear and bisectable.
- Keep capability flags in `/api/meta` aligned with what the active agent adapter supports.
