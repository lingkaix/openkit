# Channels

The Channel extension owns the external connections, confirmed ends, program sessions and delivery history of [Channels](../../docs/core/core-concepts.md#channel). Core owns access and work outcomes. No connection program receives a Core credential. The extension uses the [program protocol](../protocol/README.md) and the [storage package](../storage/README.md); it does not import NanoCore.

The two files in the deployment's Channel directory form one set. The configuration describes the ends. The history identifies repeats and uncertain attempts without saving message text. Only the extension worker reads or writes these files. [Storage](../../docs/core/storage.md#server-storage-owners) owns backup and restore behavior.

`src/channel-list.ts` projects only the caller's Channels and the connections Core permits. A waiting Channel shows only the current confirmation candidate and the live code's expiry, never a previous end. The expiry is null after a restart or when the code expires. If a new session changes whether the program accepts input, the previous direction's pending confirmations end permanently. Reconnecting in the same direction preserves them. Confirmed Channels are unaffected. For a send-only program, the destination is the sole identity in both `place` and `sender`; only the code delivered there confirms it. A member who can use but not manage a connection sees no account, diagnostic or request time. Management rights and eligible owners come from Core. The session owner reports current readiness separately from the last negotiated input capability, which survives a stop.

`createChannelHost` starts the extension worker when the Channel directory exists or a connection is added. Management and program requests use the same worker. A storage failure does not count as an empty configuration. Core checks the connection owner and switch on request and again after a fixed reply is claimed. A new account triggers reconciliation against the updated records.

`src/program-runtime.ts` checks an own program's key before parsing a request. A management change that stops a connection blocks new sessions until the command finishes. It accepts the outstanding result for up to five seconds, then ends the session and wakes any waiting poll. An unreported send remains unknown.

`src/program-endpoint.ts` handles authenticated program requests. After a connection names an account, each new session must report it before messages or delivery can start. Official programs always report an account. A different account requires new confirmation of every Channel on that connection. Pending fixed replies end before the new account takes effect, even if a program repeats its message after a restart.

`src/official-programs.ts` starts bundled programs through private pipes. A terminal login problem puts the connection on hold before OpenKit acknowledges the report. The current child can still report its last send and stop. The hold survives a server restart; changing the login or an explicit retry is required before another start.

Run `pnpm --filter @openkit/channels typecheck`, `pnpm --filter @openkit/channels lint`, `pnpm --filter @openkit/channels build` and `pnpm --filter @openkit/channels test` from the repository root. The shared test setup gives each test run its own temporary directory.
