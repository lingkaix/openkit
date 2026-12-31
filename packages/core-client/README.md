# Core Client

`@openkit/core-client` is the typed HTTP and event-stream client of NanoCore. The Web app, the administrator CLI and the integration tests use it.

Vault status, references and use history follow the shared Vault schemas and expose no storage backend.

## Boundaries

- The client owns transport, request identity, response validation and the event stream. It defines no payloads: Core records come from [`@openkit/protocol`](../protocol/README.md) and App API payloads from [`@openkit/app-api-schemas`](../app-api-schemas/README.md).
- It decides nothing. It does not infer authority, completion or a missing value, and it does not turn a page of results into a complete answer.
- It has no old names and no aliases. An operation that leaves the API leaves the client.
- It passes the caller’s reviewed `expectedReadSet` through account edits and the other configuration commands. The client never refreshes the review on retry.
- It runs in browsers and in Node.

The list and update operations for schedules return the views in [`automation.ts`](../app-api-schemas/src/automation.ts). The client preserves the distinction between a full definition and a timing view.

## Client shape

`createCoreClient` in `src/client.ts` returns:

- `client.operations[id](input, { signal })`: every JSON operation of the App API, derived from the shared operation table. Input and output types come from the schemas.
- `client.core`: server metadata and the event stream of a Turn.
- `client.artifactFiles` and `client.conversationFiles`: the operations that send or return original file bytes.
- `client.app`: the download of a Workspace archive.
- `client.auth.email`: sign-up, sign-in, sign-out, password change, registration by invitation and the current session.

## Rules that callers can rely on

- Read the Agent environment with `client.operations['runtime.agent-environment-read']({ agentId })`. Submit that Agent ID and the reviewed revision and read set with the update.
- A command without a request id gets a UUID from `createRequestId()`. When `crypto.randomUUID` is unavailable, the client uses `crypto.getRandomValues`. To retry a command whose result is unknown, send the same input with the same request id.
- The client repeats a request on its own in one case only: NanoCore refused it before any effect because the Workspace is being captured. The repeat keeps the original input and identity and has a time limit (`src/capture-retry.ts`). Network errors, unknown results and other refusals are returned to the caller.
- A sign-in, sign-up or sign-out cancels every open request on the client, including streamed uploads. Cancellation cannot tell you whether the server applied an upload already sent. The client never repeats a streamed upload.
- Before its first command, a client compares the protocol version of the server with its own and refuses to send when they differ.
- A response that does not match its schema is a `ProtocolValidationError`. A refusal by the server is an `ApiCallError`. Only a validated Core error sets `ApiCallError.coreMessage`. Pass it to `projectOperationFailure` in `@openkit/app-api-schemas` to decide which reason a person can read.
- The event stream checks each envelope, keeps the cursor and reconnects. After an invalid event it delivers what was already valid and then fails once (`src/events.ts`, `src/sse.ts`).

## Commands

- `pnpm --filter @openkit/core-client build`
- `pnpm --filter @openkit/core-client typecheck` also compiles the type tests (`src/*.test-d.ts`).
- `pnpm --filter @openkit/core-client lint`
- `pnpm --filter @openkit/core-client test`

`src/transport.test.ts` and `src/operations.test.ts` cover the wire boundary without a server.
