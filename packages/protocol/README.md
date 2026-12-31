# Protocol

A Goal Task projects each admitted Turn with its exact attempt and readable dependency deliveries. Review commands identify the delivered Item and digest. Core supplies the producing requirement, Artifact versions and entry author. A shared board change names the affected revisions without carrying their private input references. An explicit revision lookup returns only inputs readable now, never a list of hidden revisions. The review verdict supplies the accepting actor. Completion includes all selected cards, and an unreadable result is distinct from a missing result. A sender sees the state of each readable role mention through `GoalView.mentionDeliveries`. The Agent identity appears only when the sender may read the receiving Thread. A personal mention has no receipt.

`@openkit/protocol` holds the shared Core contract as TypeScript and Zod schemas: records, commands, events, errors, identifiers and retained formats. NanoCore, the clients and the Worker packages depend on it. It depends on no other OpenKit package.

What the records mean is defined in [Protocol](../../docs/core/protocol.md) and [Core Concepts](../../docs/core/core-concepts.md). When the format of retained data may change is defined in [Contract Evolution](../../docs/core/contract-evolution.md).

The Vault administration evidence of an older Audit event can include its file backend. New events retain the evidence kind alone. A Workspace restore report names items left without a value and identifies a restore that needs confirmation.

Vault operation metadata distinguishes item writes, showing a value, grant administration and withdrawal for Workspace and personal items. The Server operations for reviewing a restored deployment, confirming it and declaring an earlier place stopped use the [Vault operation schemas](../app-api-schemas/src/vault-operations.ts).

`src/models/policy-proposal.ts` defines the original Policy command and the retained Policy candidate shared by the Storage Worker and the App API.

## Boundaries

- The Zod schemas are the authority for the exact shape. The JSON Schema files in `generated/` come from them. JSON Schema cannot express every rule between fields, so a consumer that needs full validation uses the Zod schema.
- A schema checks shape. It grants no access, resolves no reference and proves no state.
- App API requests and read models belong to [`@openkit/app-api-schemas`](../app-api-schemas/README.md). Configuration belongs to [`@openkit/config-schema`](../config-schema/README.md).
- The root entry is safe for browsers. Code that needs Node cryptography uses `@openkit/protocol/digest`.

## Entry points

- `.`: records, commands, events, errors, entity ids, references, canonical JSON and the lifecycle contract.
- `./channel`: the versioned request, response and error schemas for an external [Channel](../../docs/core/communication.md#common-channel-contract) program. The examples in `conformance/channel-v1.json` cover all four methods. `ChannelSendSchema.shape.place` also supplies the App's destination limit. String limits count Unicode code points. A message that exceeds the work limit can still be a valid request. The receiver checks the frame size in bytes before parsing and checks the negotiated capabilities and session before any effect.
- `./digest`: SHA-256 over canonical JSON, exact text or bytes.
- `./operations`: static metadata of every operation, without schemas. Policy and Vault code uses it so that it does not load the App API package. The `channel` switch covers Channel and connection management and `POST /api/channels/program`. The App operations are release-coupled, unlike the four methods of the program protocol. Only the program address accepts a connection key in the `Authorization: Bearer` header.
- `exactRepeat` allows a caller to offer an identical command with its original identity when the reply is missing. Opt in only with a server test of the repeated effect. The flag is local metadata and adds no wire field.
- The `mcp` group in `./operations` covers discovery, client registration, browser decisions, code exchange and the remote MCP entry.
- `./retained`: the codecs of retained records that storage reads and writes. A Goal Task link names its card revision and the intent revision under which work was assigned.
- `./operator-cause-log`: the redacted cause log for operators.

## Source map

- `src/models/`, `src/requests/`, `src/events/`, `src/errors/`: the schemas. In `src/models/policy-v1.ts`, the `worker-environment-maintenance` grant belongs only to Server Policy. Its optional `agentOperations` lists the actions available to the autonomous administration entry. Omitting the list keeps selection mechanical. NanoCore checks the author, Agent and lifetime before use.
- `src/common/`: entity ids, canonical JSON, object references and `openkit:` URIs, the retained format marker, reasoning effort levels and the protocol version. Use these instead of a local copy.
- `src/lifecycle-contract.ts` and `src/lifecycle-commit.ts`: the lifecycle transitions of Core objects and the checks around a transition. The authority is [`docs/core/lifecycle-contract.json`](../../docs/core/lifecycle-contract.json). For a lost Sandbox, see S13 for release and P2 for delivery of the stop.
- `src/operations.ts` identifies `administration.connector-worker-check` as a read. The [App API schemas](../app-api-schemas/README.md#server-connector-and-external-action-grants) define its result and the Action links on Workspace Audit events.
- `src/contracts-port.ts`: one frozen object that groups the canonical encoder, the retained format check and the lifecycle contract.
- `conformance/`: example records that a consumer in another language can test against.

`src/models/policy-v1.ts` defines the Action identity domains shared with `@openkit/config-schema`. A Policy permission can restrict a literal member or a whole source. Only an exact version and Connection digest identify an outside-write exception. `PolicyResourceV1Schema` validates the resource, not the rights of its author.

Standing configuration operations use scoped keys. The [operation history](../../scripts/operation-stability.json) retains the identities of retired file operations so callers cannot reuse them.

## Change a schema

- Use a discriminated union with a stable field such as `type`, `kind`, `status` or `event`. Give a record, its command and its event separate named schemas. Write timestamps as strings.
- Import enums, id checks and reference codecs from `src/common/`.
- Run `pnpm --filter @openkit/protocol generate:schema` after a schema change and commit the result. `node scripts/check-generated-files.mjs` in the repository root fails when a committed file differs from what the schemas give.
- The Channel protocol has its own `CHANNEL_PROTOCOL_VERSION`. A breaking change to that contract needs a new version and new examples. It does not change the Core wire version.
- When the Core wire contract changes, `PROTOCOL_VERSION` in `src/common/version.ts` changes with it. Clients refuse a server with another version.

## Commands

- `pnpm --filter @openkit/protocol build`
- `pnpm --filter @openkit/protocol typecheck`
- `pnpm --filter @openkit/protocol lint`
- `pnpm --filter @openkit/protocol test`
- `pnpm --filter @openkit/protocol generate:schema`
