# Calls And Usage

This directory records every call of a model or a tool, and what it used.

- `gateway-storage.ts` is the only code that stores calls, measurements, the schemas of MCP Tools, the raw output of Workers and the check of a reset of a subscription. Its operations are registered in `../storage-operations/gateway.ts`.
- `usage-ledger.ts` is the entry for the code that makes calls: start a call, record what it used, finish it.
- `../composition/gateway.ts` answers `usage.read` and closes the calls that an earlier process left.
- `mcp-discovery-preview.ts` checks administrator access, the current catalog, the grant for listing tools and each HTTP sink. It uses the [runtime credential opener](../runtime/README.md) supplied by Gateway composition. A preview reports observed tools only after the temporary connection closes, the delivery evidence and Audit are recorded and the caller still has access. An unconfirmed close or delivery write requires inspection.

- `worker-mcp-gateway.ts` rechecks the complete credential set before every authenticated HTTP request, including cleanup. An initialization response proves delivery for the invocation that opened the connection. Only a Tool request can establish Tool contact. If remote cleanup fails, the temporary client still closes locally and the preview requires inspection.

## Rules

- A call is stored with the actor who caused it before Core contacts the other side. A Workspace call without an actor is refused.
- A call ends once. A call that a stopped process left open ends as unknown, because nobody can tell what the other side did.
- Store only a measured amount and where it came from. A failed call does not get an invented usage, and missing usage does not prove that nothing was contacted. `upstreamContacted: false` is stated only when a stored refusal proves it.
- A model measurement names the logical model, the provider and the model that really answered. An old record without the last one stays unknown.
- The `extensions` of a call are open for other names. The part of the Gateway is closed: an unknown value in it is refused. A rewrite keeps the parts that it does not know.
- No prompt, no answer and no secret goes into these records. A prompt is named by its digest.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/capability src/storage/usage-ledger.contract.test.ts` and the tests of the Gateway that you touched.
