# Test Support

This directory holds what several tests of NanoCore share. No production code uses it. Support here works through public operations or an operation of an owner; what arranges or reads rows directly belongs in [`../storage/test-support/`](../storage/test-support/README.md). `scripts/validate-test-governance.mjs` checks that. [The test-author role](../../../../docs/roles/test-author.md) has the rules for fixtures, and [Testing And Verification](../../../../docs/cookbooks/testing-and-verification.md#fixture-and-test-support-ownership) tells where one belongs.

## A running Core and what surrounds it

- `core-process.ts` starts the compiled Core. `stop` is the shutdown that an operator asks for, and `kill` ends the process at once, for a case about a crash. A Core that does not stop in time is killed and fails the case.
- `reserveHostPort` in `host-port.ts` reserves the Host port number across test processes and Core restarts until `disposeCores`. A UDP socket holds the number while Core alone listens on TCP.
- `outside-host.ts` stands in for a NanoHost, and `outside-agent.ts` is an agent that calls `/mcp`. `model-provider-stub.ts` answers inference requests, and `mcp-http-stub.ts` is an MCP server.
- `older-data-roots/` holds Data Roots that earlier releases wrote.
- `administrator-cli.ts` runs the bundled administrator command against a test Core for Web and App API comparisons.
- `main-loop-probe.ts` measures the main thread of a running Core.

## Arrangements

- Workers: `worker-files.ts`, `worker-secret.ts`, `worker-tools.ts`.
- Conversations and Goals: `administration-conversation.ts`, `conversation-policy.ts`, `goals.ts`, `goal-work.ts`, `governed-change.ts`, `agent-work-pause.ts`.
- Content: `notebook.ts`, `three-notebooks.ts` (Workspace Knowledge, Memory and Server Knowledge in the same words), `knowledge-page.ts`, `workspace-content.ts`, `workspace-skills.ts`, `stopped-supply-catalog.ts`, `app-actions.ts`.
- Server settings: `server-settings.ts` stores what the first start of a Core stores, for a case that writes configuration or Policy of the Server without one.
- Storage beside a running Core: `storage-beside-core.ts` sends a write again that is refused because Core uses the same file at that moment.
- Secrets: `stored-credentials.ts`, `vault-values.ts`.
- Damage: `damaged-turn-record.ts`, `unresolved-channel-refusal.ts`.
- Workspace fixtures: `workspace-fixture.ts` creates canonical Users, one Workspace and its active memberships through identity, provisioning and invitation owner operations. It exposes no database handle. `createLocalWorkspaceFixture` uses the production local-identity initializer.
- Running Turns: `running-turn.ts` starts a private Thread and Turn through work-history owner operations, for cases that need a controlled running Turn without a Worker execution.
- Worker Turns: `seeded-worker-runner.ts` runs the queue of Worker Turns in the test process, with a stand-in Host that stops before a Sandbox is made.

## Smaller helpers

- `entity-ids.ts` gives a named test record one ID for the whole test process. Another process gets the ID from the test.
- `retained-tree.ts` compares files or a whole directory byte for byte. Assert the result of `compare`; `toEqual` on the bytes prints all of them.
- `internal-agent-prompts.ts` reads the instructions and Tool names that a model got.
- `operation-inputs.ts` reads the published description of the App API.
- `mcp-tool-policy.ts` builds Policy conditions for Tools.

## Coverage

`coverage-v8-core.mjs` and `coverage-v8-core-provider.mjs` add the processes that `core-process.ts` starts to the coverage number, and `coverage-reports.ts` keeps their reports. A process counts when it ended by itself. The number leaves out killed processes, programs that Core starts, and worker threads that a case starts in the test process itself, so it is a lower bound. The end of a run prints what was counted, killed and lost.

## Verification

Build NanoCore, its workspace dependencies and `@openkit/retrieval-kernel` first: `core-process.ts` runs the compiled Core, and Core starts the local search program. Then run the tests that use the changed file.
