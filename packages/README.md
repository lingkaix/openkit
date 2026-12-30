# Shared Packages (`packages/`)

Each directory here is one package of the workspace, with its own `README.md`. A package never imports an app. It gets an `AGENTS.md` only when it has rules for agents that no other owner has. [The toolchain guide](../docs/toolchain.md#setup-and-dependency-procedure) tells how to add one; its scripts take the names of the root tasks (`build`, `test`, `typecheck`, `lint`, `format`).

| Package | Purpose |
| --- | --- |
| [`protocol`](protocol/README.md) | The records and events that Core and its clients share. |
| [`channels`](channels/README.md) | Connections to outside programs, Channel bindings and message delivery. |
| [`app-api-schemas`](app-api-schemas/README.md) | The requests and answers of the App API and its table of operations. |
| [`core-client`](core-client/README.md) | The typed client of the App API, for the Web app and tests. |
| [`config-schema`](config-schema/README.md) | The configuration files, the catalog, the package of a Worker and the Workspace export. |
| [`policy-kernel`](policy-kernel/README.md) | Decides whether given facts allow an access. |
| [`storage`](storage/README.md) | Reads and writes files safely for Core. |
| [`retrieval-kernel`](retrieval-kernel/README.md) | The local search program, in Rust. |
| [`knowledge-ui`](knowledge-ui/README.md) | The browser for Knowledge in the Web app. |
| [`worker-protocol`](worker-protocol/README.md) | What Core, a NanoHost and a Worker say to each other. |
| [`worker-shim`](worker-shim/README.md) | The program that runs the native agents inside a Sandbox. |
| [`pi-runtime-host`](pi-runtime-host/README.md) | The process in which the shim runs Pi. |
| [`pi-runtime-contract`](pi-runtime-contract/README.md) | The private channel contract that the Pi host and the shim share. |
| [`codex-app-server-schema`](codex-app-server-schema/README.md) | A copy of the message schema of the Codex app server. |
| [`models-dev-catalog`](models-dev-catalog/README.md) | A copy of the public models.dev catalog. |

Tests share one [temporary directory for each run](../tests/README.md#temporary-fixtures).
