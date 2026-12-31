# Pi Runtime Host

`@openkit/pi-runtime-host` is the process that runs the Pi SDK for one resident Pi session in the Worker image. The Pi adapter of the [Worker Shim](../worker-shim/README.md) (`packages/worker-shim/src/adapters/pi.ts`) starts it and is its only client. User packages, Extensions, Skills and prompt templates run in this process, never in the Shim.

## Boundaries

- One process serves one session: it holds one native Pi conversation, sends one prompt per Turn and reports one settled outcome per Turn.
- The control channel is private: UTF-8 JSON lines on file descriptor 3, with the shapes in `src/channel.ts` and the shared bounds and reasons in the [private contract](../pi-runtime-contract/README.md). Extensions can write to standard output and standard error, so neither stream carries a control frame.
- Inference and OpenKit MCP go through loopback URLs with loopback credentials. The host keeps both credentials in memory and redacts them from what it sends. It does not read `auth.json` or `models.json`, and it does not refresh a model catalog.
- User settings, packages, Extensions, Skills and local MCP servers load with Pi's own precedence. The admitted model, the managed OpenKit MCP servers and the selected Skills win over a user entry with the same name, and user files stay unchanged. Any selected Skill that Pi cannot load or that collides with another selected Skill fails `open` before a Turn starts and names its index. A managed MCP server also wins over a user server whose name differs only in `-` and `_`, because Pi derives the same tool names from both. The rule that a Worker has full permission inside its Sandbox is in [Sandbox](../../docs/core/sandbox.md).
- A resumed conversation must be the exact file that its handle names. The host never searches for, repairs or replaces another file.
- Process supervision, stop proof, credential creation, evidence capture and product state belong to the Shim and to NanoCore.

## Source map

- `src/bin/openkit-pi-runtime-host.ts`: the entry. It takes no arguments and turns off Pi's update check, telemetry and online features.
- `src/host.ts`: `PiRuntimeHost`, the states of the session and the Turn, setup and cancellation.
- `src/channel.ts`: requests, responses, events, framing and redaction.
- `src/identity.ts`: session file allocation and resume proof. The private contract encodes and checks the handle and its digest.
- `src/outcome.ts`: the outcome of a Turn and the closed list of failure reasons.
- `src/capability-mcp.ts`: the managed MCP servers over the servers of the user, their setup state, redaction, and longer wait times for the managed Knowledge calls.
- `src/test-support/`: loopback inference and capability servers and a process client for tests.

Relative imports carry the `.ts` extension, so tests and the Shim can start the source entry directly with Node type stripping. The build rewrites them to `.js`.

## Pinned Pi release

The host and NanoCore pin the same version of Pi AI. The host needs the exact Pi release in `package.json` together with the patch that `pnpm-workspace.yaml` applies from `patches/`. The host also imports private files of that release. A plain npm installation of Pi is not equivalent. When you upgrade Pi, update the patch, the private imports and the host tests in the same change, and move the version in [`containers/worker-runtimes/versions.json`](../../containers/worker-runtimes/versions.json).

## Commands

- `pnpm --filter @openkit/pi-runtime-host build`
- `pnpm --filter @openkit/pi-runtime-host typecheck`
- `pnpm --filter @openkit/pi-runtime-host lint`
- `pnpm --filter @openkit/pi-runtime-host test`

The tests start the real host process and the pinned SDK against loopback servers. They need no network and no provider account.
