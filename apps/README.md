# Applications (`apps/`)

Each directory here is one application that is built and operated on its own:

- [`nanocore`](nanocore/README.md): the server.
- [`web`](web/README.md): the Web app.
- [`nanohost`](nanohost/README.md): the program on a machine that runs Workers, in Rust.

An application has its own `README.md`, and an `AGENTS.md` only when it has rules for agents that no other owner has. [The toolchain guide](../docs/toolchain.md#setup-and-dependency-procedure) tells how to add one; its scripts take the names of the root tasks (`build`, `test`, `lint`, `format`). NanoHost follows the same tasks: its package scripts call Cargo, so the root commands include it.
