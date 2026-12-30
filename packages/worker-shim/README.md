# Worker Shim

`@openkit/worker-shim` is the OpenKit supervisor that runs inside a Sandbox. It takes work commands from NanoCore through the NanoHost carrier, starts and stops the native agent runtimes, and returns transcript, status and collected evidence. It is built into the Worker image; NanoCore never imports it.

What a Worker, a Sandbox and a Worker incarnation promise is defined in [Sandbox](../../docs/core/sandbox.md), [Runtime Model](../../docs/core/runtime-model.md) and [Fault Tolerance](../../docs/core/fault-tolerance.md). The wire shapes belong to [`@openkit/worker-protocol`](../worker-protocol/README.md).

## Boundaries

- The Shim holds no product authority. It reports evidence; Core decides admission, outcome and release.
- It makes no direct connection to NanoCore, the Gateway or an upstream MCP server. The Sandbox reaches it only through two fixed loopback listeners in `src/integration-client.ts`: one for the NanoHost carrier and one for the native runtimes.
- Native runtimes receive session loopback credentials, never the upstream route tokens of a Turn.
- Each runtime is driven through its own primary interface. Do not put an ACP bridge in front of a runtime whose primary interface is not ACP. The reasons are in the [Harness Protocols decision](../../docs/decisions/20261212-harness_protocols.md).
- The package imports no app code. It keeps runtime differences inside `src/adapters/` and the shared behavior in the Harness.

## Source map

- `src/bin/openkit-worker-shim.ts`: the image entry. It takes no arguments and runs the Harness.
- `src/harness.ts`: the shared command poll loop (running independent per-Harness execution and result acknowledgement concurrently so a slow or refused Harness never blocks siblings) and the resident sessions (`WorkerHarness`). The same file holds `WorkerShim`, the desired-state supervisor behind `src/worker-shim-port.ts`; its tests run it, and the image entry does not run it yet.
- `src/turn.ts`, `src/turn-timeline.ts`: one Turn from input checks to final status, with its bounded failure diagnostics. Any damaged, unsupported, missing, digest-mismatched, or unloadable supplied Skill stops the start before native work and reports the Skill ID without paths or runtime text.
- `src/integration-client.ts`: the loopback listeners, session credentials and Turn-bound routes.
- `src/control-client.ts`, `src/transcript.ts`: control events, heartbeats and the transcript.
- `src/workspace-git.ts`: Git checkout and empty work slots. An existing work slot keeps its bytes.
- `src/process-supervisor.ts`, `src/lifecycle-deadline.ts`: child process ownership, stop proof and the shared deadline defaults.
- `src/live-report.ts`: the contract and adapter versions that this image reports to Core.
- `src/runtime-capture.ts`, `src/codex-runtime-capture.ts`, `src/adapters/pi-runtime-capture.ts`: the native records that a Turn keeps as evidence.
- `src/credential-helper-*.ts`, `src/credential-ssh-agent.ts`: the Git, Docker, AWS, Kubernetes and Google credential helpers and the SSH agent. One executable, `dist/credential-helper-cli.js`, serves all helper names in `package.json`.
- `src/action-client.ts`: the private socket for the [OpenKit Actions Skill](../../skills/openkit-actions/SKILL.md). The integration client checks the Turn and reply identity before forwarding a result. For a pending read or write it passes only the approval request ID and Core’s instructions with the pending outcome. A matched login stop carries only the status, failed or unknown outcome and nullable renewer label. Only a write can report an unknown effect with this stop. Inspect the outcome before a new call.
- `src/neutral-worker-identity.txt`: the only text of the default Worker identity. Adapters project it through each runtime's own prompt mechanism, and a prompt that the user wrote wins. A runtime that cannot give the user's prompt this priority does not get the default identity.

## Adapters

`src/adapter-registry.ts` holds the resident adapter contract and `WORKER_ADAPTERS`, the runtimes that this release can start. The set equals `RELEASE_ADAPTER_KINDS` in `@openkit/worker-protocol`. An adapter id that is not in the registry is refused before native work.

- Codex: `src/adapters/codex.ts` over Codex app-server. The adapter keeps Skill descriptions visible to the model and checks the model name in retained Turn usage records.
- OpenCode: `src/adapters/opencode.ts` over the OpenCode server.
- Pi: `src/adapters/pi.ts` over the [Pi Runtime Host](../pi-runtime-host/README.md).
- DeepSeek: `src/adapters/deepseek.ts` over ACP. It is implemented and tested but not registered, because the pinned runtime reports different outcomes with one stop reason.

Before you add an adapter or change how one talks to its runtime, read these in order: the Harness Protocols decision, [`src/adapters/acp-v2.ts`](src/adapters/acp-v2.ts) (the feature yardstick and the guarantees that ACP does not cover), [`src/adapters/acp-v2-profiles.ts`](src/adapters/acp-v2-profiles.ts) (what was measured for each runtime), and `src/adapter-registry.ts`. A new runtime is one registry entry, one entry in the `@openkit/worker-protocol` adapter tables and one adapter module; it adds no Worker image.

The native configuration of the user loads in every runtime. When one of its entries has the id of an entry that OpenKit protects (its model provider, a managed MCP server or a selected Skill), the adapter applies the OpenKit entry last. That entry wins, the Turn goes on, and no file of the user changes. The adapter reports a warning where it finds such a collision. On Codex and Pi, an MCP entry of the user also collides when its name differs from the managed id only in `-` and `_`, because both names give the same tool names: the entry of the user is off for that session. Codex merges two entries of one name field by field, so when the user has the exact id, the OpenKit entry runs under a free name such as `<id>-openkit`, and the warning names it. No collision of MCP names refuses the work. One other collision does, on purpose: Codex with a native Login refuses an `openai` provider that sets `model_catalog_url`, because Codex sends the Login to the model catalog, and only OpenKit chooses the addresses that get the Login. Codex itself refuses an address outside its ChatGPT hosts; OpenKit refuses every address of the user. Two choices in the file of the user can still stop a Turn, and both are rules of Codex: Codex refuses to read a configuration that it finds invalid (for example, an MCP entry with both `command` and `url`), so OpenKit cannot open the session; and Codex does not start a Thread when an enabled MCP entry of the user with `required = true` cannot connect. In both cases the Turn fails, and its error names the MCP entry and the kind of problem and asks the user to correct it. It never repeats text of Codex, because that text can hold a value of the file. An entry that OpenKit turned off cannot stop a Turn through `required`. Code of the user (a plugin, a hook or an Extension) that rewrites a protected entry while it runs is outside support, and OpenKit does not promise to prevent it. An explicit deny rule of the user stays in force (the Codex and OpenCode tests prove it), although the runtime starts with full permission inside its Sandbox.

The [Worker protocol](../worker-protocol/src/worker-contract.ts) lists the native versions and features that Core admits. The deployed runtime versions are in [`containers/worker-runtimes/versions.json`](../../containers/worker-runtimes/versions.json). This package pins the same versions as development dependencies so that the tests run the real runtimes.

## Commands

- `pnpm --filter @openkit/worker-shim build`
- `pnpm --filter @openkit/worker-shim typecheck`
- `pnpm --filter @openkit/worker-shim lint`
- `pnpm --filter @openkit/worker-shim test`
- `pnpm --filter @openkit/worker-shim exec vitest run src/turn.test.ts` runs one file.
- `pnpm --filter @openkit/worker-shim run test:local -- src/adapters/opencode-native.test.ts` runs native adapter tests on a developer machine: one at a time, in a disposable home, without your own runtime configuration, and with a check for leaked child processes.

Build `@openkit/protocol`, `@openkit/storage`, `@openkit/codex-app-server-schema`, `@openkit/worker-protocol`, `@openkit/config-schema` and [`@openkit/pi-runtime-contract`](../pi-runtime-contract/README.md) first. The Pi tests start the host from the source of `packages/pi-runtime-host`.

## Tests

- `vitest.config.ts` runs three projects. Files that use the fixed loopback listener or start the real DeepSeek runtime run one at a time; a new file of either kind goes into that list.
- Tests of real runtimes use loopback stand-ins for the model and for MCP. No test here needs a provider account.
- Run the tests as an unprivileged user. Permission-refusal cases prove nothing when root runs them.
- `src/adapters/*-fault.test.ts` cover peer faults for each runtime protocol; `src/adapters/*-input-consumed.test.ts` cover the evidence that a runtime read its input.
- `src/qualification/` checks a runtime version before its pin moves.
- `snapshots/codex-0.153.4/` holds input for the provenance parser tests. It is not the deployed Codex version.
