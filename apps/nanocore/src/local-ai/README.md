# Local AI

This directory owns NanoCore's built-in local AI backends: pinned model and runtime artifact admission, retained backend enablement, supervised loopback processes, route supply, and the administrator operations for status, enablement, and disablement.

## Boundaries

- `catalog.ts` names the supported pinned artifacts, licenses, byte sizes, digests, publication paths, and server arguments. It does not download or execute an artifact.
- `download.ts` downloads one pinned artifact, verifies its complete bytes before publication, contains archive extraction inside staging, and reuses an already published directory.
- `store.ts` owns the retained `state.json` schema under the server files local-ai directory. Corrupt, unreadable, or unsupported retained state fails closed and is never replaced by a default.
- `supervisor.ts` owns serialized enable, restore, health, disable, and shutdown behavior for the supervised backends. It publishes loopback route supply only for the selected ready model. Status reads report the current phase without starting programs. Speech enablement and restoration check for ffmpeg asynchronously.
- `speech-worker.ts` is the child transcription worker. It keeps transcription off the NanoCore event loop and receives one transcription at a time.
- `operations.ts` projects supervisor status, enable, and disable behavior into the administrator operation family.
- `supply.ts` and `title-abort.ts` connect route consumers and in-flight title or speech requests to the active supervisor without creating another lifecycle owner.

The Apple-native backend is a declared backend identity only in this phase; this directory does not start it. Fixture loopback attachment is test support and does not download artifacts or spawn children.

## Workflow

Keep artifact admission and lifecycle ownership separate: change pins in `catalog.ts`, byte verification or archive behavior in `download.ts`, retained state in `store.ts`, process lifecycle in `supervisor.ts`, and route projection in `supply.ts` or `operations.ts`. Do not remap an unselected or missing model to another local model.

Run the focused suite with:

```bash
pnpm --filter @openkit/nanocore exec vitest run src/local-ai --maxWorkers=2
```
