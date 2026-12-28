# Administration

This directory has three parts: the private conversation in which an administrator inspects the server and prepares changes, the autonomous Server administration entry started for maintenance cases that need judgment, and the operations on the MCP servers of the whole server.

## The conversation

`administration-conversation.ts` runs it in the personal Workspace of the administrator, in a Thread that nobody else can continue. It is an ordinary conversation with stored Turns, on the shared loop of `../internal-agents/`.

- Core checks that the person is an administrator when the message comes and again before each Tool call. The model never sees a Token.
- `administration-tools.ts` fixes the nine Tools and their order: read the configuration and its schema, propose and dispatch a change, list, show, prepare and recover Worker environments, and read the state of the Host. There is no shell and no other Tool.
- A proposed change is an Artifact. A person applies it with `administration.configuration-apply` after they read it. The dispatch Tool applies a candidate only when a loaded Policy statement already allows exactly that; `../config/worker-git-read-delegation.ts` decides it.
- `configuration-tools.ts` sends Policy proposals to [History](../history/README.md) on the authenticated person's private Thread. Only a newly acknowledged Tool admission can start preparation. Inspection cannot resume a Tool or authorize publication.
- Activating or purging a Worker environment stays with a person.
- `administration.conversation-submit` waits up to 50 seconds for the answer and otherwise returns `202` with `outcome: 'accepted'` and the running Turn while the work continues.
- `nanohost.runtime-target` gives the last stored state of the Host with its time. It does not ask the Host.

## Autonomous Server administration entry

`operations-agent.ts` and `operations-work-operations.ts` start the same administration agent role (`assistant`) in one Server-owned `administration` Thread (`SERVER_ADMINISTRATION_THREAD_ID`, visible only to current deployment administrators) when mechanical Worker-image maintenance ends with a typed case needing judgment (`defaults_or_layout_changed`, or two consecutive audited `worker_environment.maintenance.applied` failures for the same Agent and target image).

- It holds no Token and no administrator credential. Every read and Server Knowledge finding handoff asks the single Policy Kernel (`../policy/operations-agent-policy.ts`) under the active Server Policy statement (`agentOperations`) and stops immediately if that statement is withdrawn or its author loses administrator authority (`A-POL-64`).
- It uses five bounded read-and-propose Tools (`operations.worker-image.{status,diff,failed-step}` and `operations.server-knowledge.{read,propose}`), redacts secrets from all outputs, marks recommendations drawn from untrusted external image/error text, and always hands operational findings to the Server Knowledge Manager as a Proposal for administrator review.
- Before starting a Turn, Core checks the Gateway's availability for the selected model. When no route is usable, the case stays open for a later handoff.
- If Core cannot record the decision to start a review, it fails the new Turn with the reason before calling the model. If it cannot record a refusal, it logs one warning without storage details and still enforces the refusal.
- The failed-step Tool reports only attempts for the requested image and identifies the deciding Server rule from each recorded evaluation. A success or a failed attempt for another image breaks the sequence of failures.
- Turn and receipt identities derive from `(agentId, targetDigest, reason)` without administrator identity so the same case starts at most one Turn across restarts and administrator changes.

## MCP servers of the server

`../capability/server-mcp-operations.ts` creates, updates, selects and removes them in [the catalog](../catalog/README.md). `../capability/mcp-discovery-preview.ts` contacts one and shows its Tools before an administrator uses it.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/administration src/internal-agents/internal-agent-loop.test.ts`, and then the package checks of the [source guide](../README.md).
