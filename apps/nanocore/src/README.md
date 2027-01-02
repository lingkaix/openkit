# NanoCore Source

[The module map](../../../docs/core/module-map.md) lists the owner modules of NanoCore, what each one is responsible for, and the directory where its code starts. `composition/modules.ts` creates these modules in dependency order, and `composition/compose.ts` joins them. Start there when you look for the owner of a behaviour. This guide describes what stands at the top of the source tree and what the directories have in common.

## Entry points

- `index.ts` starts and stops the process. [The bootstrap guide](bootstrap/README.md) gives the order.
- `app.ts` builds the HTTP application: middleware, authentication and the registration of routes. Product handlers belong to the owner modules.
- `operation-invocation.ts` runs a public operation whose binding is `json`. `operation-admission.ts` checks the input, the caller and the permission for that call and for `workspace.archive-download`. `operation-json-routes.ts` serves each operation whose binding is `json`. `workspace.archive-download` is `GET /api/app/workspaces/{workspaceId}/exports/{exportId}/archive`. `workspace/workspace-operations.ts` admits that route with `prepareOperation` and streams the archive.
- `tool-input.ts` owns the model-facing JSON Schema projection (`modelToolInputSchema`, `io: 'input'` with `$schema` stripped and fail-closed top-level object check) and bounded Zod argument-validation error formatting (`formatToolInputError`, `boundErrorText`) shared across internal Agent Tools, Remote MCP, Worker MCP, and `operation-admission.ts`. Every Tool derives its published JSON Schema from its validating Zod schema without a separate hand-written copy, and invalid arguments report bounded field paths and Zod messages without echoing unknown keys, caller values, or custom refinement text.
- `openapi.ts` holds the source catalog of the App API routes. The running server registers its routes from it, and [the OpenAPI document](../openapi/README.md) is generated from it.
- `storage-worker-entry.ts` is the storage worker. It names the bundle of storage operations of each owner file. `storage/file-worker-entry.ts` joins each owner's file handlers in the file worker.
- `http-server-options.ts` holds the receive and idle deadlines of the App listener. The HTTP/2 listener for a NanoHost is separate (`nanohost-listener.ts`) and has no idle limit.
- `telemetry.ts` records process-stage durations and HTTP response-handoff spans for failed, slow (current default `1000` ms), and mutating requests while omitting fast successful reads and calls on the three host and Worker transport loops (`/api/nanohost/transport/objects/exchange`, `/worker-control/heartbeat`, `/worker-control/harness/poll`). `telemetry-local-exporter.ts` writes compressed `.jsonl.gz` batches (readable with `zcat`) to the sibling `<Data Root>.telemetry/` directory outside backed-up data, bounded per UTC day (`OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY`, current default `33554432` bytes) and in total (`OPENKIT_TELEMETRY_LOCAL_MAX_BYTES`, current default `268435456` bytes), and exposes live on-disk byte counts through `diagnostics.app` (`process.telemetry.local`). They are never product records, audit or evidence, and low disk space stops them first.
- `openkit-operator.ts` and `openkit-restore.ts` are the commands for a stopped server.

## Entry for outside agents

`auth/mcp-oauth.ts` serves discovery, signed client registration and the authorization code exchange. The two browser operations preview a connection and record the person’s decision in a short-lived code. Identity issues and revokes the resulting Token.

`entry/remote-mcp-routes.ts` serves `/mcp` for the agent that a person connects with a Token, after bearer authentication. `entry/remote-mcp-tools.ts` makes the Tool list, the search and the contracts from the operation definitions, `entry/remote-mcp-guide.ts` holds what an agent reads about working here, `entry/remote-mcp-work-context.ts` adds what its Workspace holds, and `entry/remote-mcp-audit.ts` records each request. `callableOperations` in `operation-admission.ts` decides what an agent finds, with the decision that a call gets. Every call goes through the same admission as any other call, so this entry has no authority of its own.

## Behaviour that crosses directories

- An owner registers the commands that it runs after an approval by the server name of that approval. The Actions of Light Apps use `openkit-actions`.
- `conversation/message-files.ts` takes a message together with its files in one body, as the second form of `conversation.submit`. It uses the same upload as Artifacts (`withUploadedFiles` in `files/artifacts.ts`). The write that stores the message moves the checked files to its Turn (`history/turn-files.ts`), so an accepted message has all its files and a refused one leaves none. Run `src/conversation/files-with-a-message.contract.test.ts` after a change here.
- `composition/files.ts` lists the Reviews and the recoveries of files that wait for a person.

## Shared directories

- `docker/` holds tests of the container images. [`test-support/`](test-support/README.md) holds fixtures that several tests share.
- [`lib/`](lib/README.md) holds shared record-absence errors, text paging, loopback address checks, UUID functions and generic credential redaction. Put new behavior with its owner.
- `contract/` holds contract tests that no single owner directory could hold.

## Rules

- Protocol and App API schemas belong to `packages/protocol` and `packages/app-api-schemas`. NanoCore uses them and defines no second version of them.
- Main does no database work after the start. File workers run the registered product file operations. Main still writes local telemetry when it is on, and `work_artifact_submit` reads the captured file on Main before publication (`src/runtime/openkit-work-tools.ts`). Register a storage or file operation with its owner as described in [the storage guide](storage/README.md).
- Do not add a layer (controller, service, repository, facade, container) that has no present need.
- Read the `README.md` of a directory before you change it.

## Verification

```bash
pnpm --filter @openkit/nanocore run typecheck
pnpm --filter @openkit/nanocore run lint
pnpm --filter @openkit/nanocore run test
pnpm --filter @openkit/nanocore run build
```

Run `openapi:generate` and `openapi:validate` when an App API operation or its schema changes.
