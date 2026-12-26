# Administration

This directory has two parts: the private conversation in which an administrator inspects the server and prepares changes, and the operations on the MCP servers of the whole server.

## The conversation

`administration-conversation.ts` runs it in the personal Workspace of the administrator, in a Thread that nobody else can continue. It is an ordinary conversation with stored Turns, on the shared loop of `../internal-agents/`.

- Core checks that the person is an administrator when the message comes and again before each Tool call. The model never sees a Token.
- `administration-tools.ts` fixes the nine Tools and their order: read the configuration and its schema, propose and dispatch a change, list, show, prepare and recover Worker environments, and read the state of the Host. There is no shell and no other Tool.
- A proposed change is an Artifact. A person applies it with `administration.configuration-apply` after they read it. The dispatch Tool applies a candidate only when a loaded Policy statement already allows exactly that; `../config/worker-git-read-delegation.ts` decides it.
- Activating or purging a Worker environment stays with a person.
- `administration.conversation-submit` waits up to 50 seconds for the answer and otherwise returns `202` with `outcome: 'accepted'` and the running Turn while the work continues.
- `nanohost.runtime-target` gives the last stored state of the Host with its time. It does not ask the Host.

## MCP servers of the server

`../capability/server-mcp-operations.ts` creates, updates, selects and removes them in [the catalog](../catalog/README.md). `../capability/mcp-discovery-preview.ts` contacts one and shows its Tools before an administrator uses it.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/administration src/internal-agents/internal-agent-loop.test.ts`, and then the package checks of the [source guide](../README.md).
