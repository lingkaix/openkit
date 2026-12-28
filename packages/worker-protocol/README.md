# Worker Protocol

`@openkit/worker-protocol` has the schemas of what Core, a NanoHost and the software in a Sandbox say to each other. It holds no state, starts nothing and reads no native output of an agent. [Runtime model](../../docs/core/runtime-model.md) and [Sandbox](../../docs/core/sandbox.md) have the promises.

- `index.ts`: the control requests and answers, the heartbeat, the events and transcript that a Worker reports, and the restricted copies of native output.
- `harness-control.ts`: the commands from Core to the resident program in the Sandbox (the Harness): open a session, start, steer or interrupt a Turn, and stop; their results and refusals.
- `nanohost-objects.ts`: what Core wants to exist on a Host, and what the Host reports.
- `HostImagePresenceResultSchema` describes one archive read. Its digest identifies the query even when the archive is absent. The object phase `absent` concerns the lifetime of the object.
- `worker-contract.ts`: what a Worker image must report about itself, and the table of agent versions that Core accepts.
- `adapter-supply.ts` and `release-adapter-kinds.ts`: which kinds of Skills each agent can get, and the names of the agents. Change the table with the [Worker runtime pins](../../containers/worker-runtimes/versions.json). Core refuses what is not in the table; a report of a Worker adds nothing.
- `credential-helper.ts`: how a credential program in the Sandbox asks for a secret.
- `native-environment.ts`: the public environment values of an agent. It lists the names that nobody can set, because the shim or the agent adapter needs them. It is an entry of its own (`@openkit/worker-protocol/native-environment`) that also works in a browser.

## Rules

- A writer uses the exact schema, which refuses an unknown field. A reader uses the schema with `Reader` in its name, or the canonical name for events and transcripts: it drops an unknown description and refuses an unknown value that decides something. Commands stay exact in both directions.
- Control messages and stored records have separate versions.
- A Worker reports its answer as `assistant-message`. `text` counts when it is there, also when it is empty; otherwise the text parts are joined.
- A secret, a time allowance and the text of a steering message travel only in the live command. The stored form of the command has references and digests.
- A failure before the agent starts has one of a fixed set of reasons and no free text.
- An ID of a Core record is checked for its kind. IDs of the native agent stay opaque.
- The limits are constants beside the schemas; do not copy them into a guide.

Run `pnpm --filter @openkit/worker-protocol test`, and then the tests of `worker-shim` and NanoCore that use the changed schema.
