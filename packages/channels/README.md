# Channels

The Channel extension owns the external connections, confirmed ends, program sessions and delivery history of [Channels](../../docs/core/core-concepts.md#channel). Core owns access and work outcomes. No connection program receives a Core credential. The extension uses the [program protocol](../protocol/README.md) and the [storage package](../storage/README.md); it does not import NanoCore.

The two files in the deployment's Channel directory form one set. The configuration describes the ends. The history identifies repeats and uncertain attempts without saving message text. Only the extension worker reads or writes these files. [Storage](../../docs/core/storage.md#server-storage-owners) owns backup and restore behavior.

[A program of somebody else](../../skills/openkit-ops/references/channel-program.en.md) connects a chat system that OpenKit does not support. `examples/telegram.mjs` is the program that this page prints, and its tests keep both the same.

Run `pnpm --filter @openkit/channels typecheck`, `pnpm --filter @openkit/channels lint`, `pnpm --filter @openkit/channels build` and `pnpm --filter @openkit/channels test` from the repository root. The shared test setup gives each test run its own temporary directory.
