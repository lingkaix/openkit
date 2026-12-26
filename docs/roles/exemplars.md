---
status: Accepted
---
# Repository Exemplars

One reviewed example per common kind of work, so that a worker copies a good pattern instead of the nearest one. Use it when repository code is in scope (AGENTS.md W-12), and leave it out of a derive task (AGENTS.md P-7a). Read the named code first; the notes only say what to look for.

## Operation Of NanoCore, From The Schema To The Database

Candidate sets and human judgements: the operation definitions in `packages/app-api-schemas/src/evaluation-operations.ts` and `packages/app-api-schemas/src/evaluation-judgement-operations.ts`, the implementations in `apps/nanocore/src/evaluation/evaluation-operations.ts`, the storage operations in `apps/nanocore/src/evaluation/evaluation-storage.ts`, their registration in `apps/nanocore/src/storage-operations/history.ts`, and the module in `apps/nanocore/src/composition/evaluation.ts`.

Copy this:

- Declare the request, the response and the operation once in `packages/app-api-schemas`. NanoCore imports them and defines no second shape.
- Keep the implementation thin: it checks what only the entry knows, passes the caller on, calls the storage function, and turns the known refusals of the owner into the public error.
- Put the decision into the registered storage operation. It checks the caller again, writes the change and the receipt in one transaction, and says how a repeated request is answered. This example needs no audit event. When [Evidence](../core/evidence.md#audit-producers) asks for one, write it in the same transaction with `appendAuditEvent`, as `apps/nanocore/src/runtime/agent-storage.ts` does.
- Give the module one small composition file. It holds no logic.

Do not copy:

- The size of `evaluation-storage.ts`. It also judges Artifacts and Materials; a new owner with one kind of record needs far less.

## Promise Proved Through The Public Entry

One person asks for the use of a secret and another one decides: `apps/nanocore/src/contract/one-person-asks-for-a-grant-and-another-approves.test.ts`.

Copy this:

- Name the file after the promise, and each case after what a person sees.
- Start the real server process with `apps/nanocore/src/test-support/core-process.ts`, seed one team, copy its data for each case, and speak only through public operations.
- Put the refusals beside the success: the wrong person, the person who asked, a changed repeat, and authority that ended in between. After each refusal, read the public list to show that nothing happened.

Do not copy:

- Its reference to an archived specification. Name the Core promise and nothing else.

## Harness Adapter Against A Scripted Peer

Admission of the Pi runtime: `packages/worker-shim/src/qualification/pi-admission.qualification.test.ts` with `packages/worker-shim/src/test-support/pi-qualification-host.mjs`.

Copy this:

- Drive the real adapter through its public functions, and replace only the outside runtime that it does not own.
- Give each clause one accepted and one refused case, and check the effect that can be seen: the processes ended, and no forbidden call was made.
- Declare the platform at the top of the file when the check needs one.

Do not copy:

- The made-up `launchId` value `session-qual`; use an identifier of the real form.
- The short fixed wait in `settledStatus`; wait for a mark of the boundary when it has one.

## Web Screen

What needs a person, over all Workspaces: `apps/web/src/screens/workspace/OverviewScreen.tsx`, `apps/web/src/screens/workspace/data.ts` and `apps/web/src/screens/workspace/workspace.test.tsx`.

Copy this:

- Define each server read once as a query option factory over `@openkit/core-client`, and share it between hooks and observers.
- Hide stored data when the server refuses the read, and disable the actions while the connection is lost.
- Show loading, empty, failed, refused and disconnected states, and test each one as the person sees it.
- Use the existing primitives and the bridge tokens only.

Do not copy:

- The work-package labels in the comments (`WP-6`, `board 07`).
- The size of the test file; a new screen gets its own.

## Core Document

`docs/core/identity.md`.

Copy this:

- Open with what the document owns and what it does not own, with a link to the owner of each neighbouring concern.
- Write each promise as one plain sentence that a reviewer can decide, followed by its ID, its tier and its enforcer.
- Name no path, table, wire field or release.

## Cookbook

`docs/cookbooks/docker-test-env.md`.

Copy this:

- Say first what the page is for and when the reader does not need it.
- Give bare commands, and point to the owner of a version instead of repeating it.
- Say plainly what a second run in another environment proves and what it does not.

Do not copy:

- A list of the inputs of a script. The script is their only home.

## Choosing And Replacing An Exemplar

Keep one exemplar per kind of work. It is on `main`, was reviewed by someone other than its author (AGENTS.md P-18), and uses no retired mechanism. When no candidate is good enough, write "no exemplar yet". A change that deletes or replaces an exemplar, or lands a clearer one, updates this file in the same change.
