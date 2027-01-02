# History

This directory owns Threads, Turns, Items, their events, Artifacts, and requests that wait for a person.

## Entry files

- `work-history.ts` reads the history of a Workspace or Server off the main thread.
- `work-history-writes.ts` writes Threads, Turns, Items, and Turn lifecycle changes off the main thread.
- `history-tx.ts` is the public in-transaction entry for other modules running inside an existing Workspace or Core storage transaction (`A-STO-10`, `A-STO-42`).
- `artifact-tx.ts` is the public in-transaction entry for Artifact and Review reads and writes.
- `artifacts.ts` is the public entry for Artifact and Artifact Review in-transaction helpers and Artifact command input types.
- `workspace-artifacts.ts` reads and writes Workspace Artifacts off the main thread (`connectArtifacts`, `listArtifacts`, `searchArtifacts`, `readArtifact`, `listArtifactVersions`, `mayReadArtifact`, `importArtifact`, `commitArtifactVersion`, `outputArtifact`, `keepConfigurationOutcome`, `introduceArtifact`).
- `agent-start.ts` starts a stopped retained chat Agent off the main thread (`startAgent`).
- `core-agent-ids.ts` is the single owner home for built-in Core agent identifiers (`QUICK_CHAT_AGENT_ID`, `GOAL_COORDINATOR_AGENT_ID`, `KNOWLEDGE_MANAGER_AGENT_ID`).
- `administration-invocation.ts` accepts a private Policy command or settles an admitted Administration Tool with its original Item and reference. `policy-proposal-proof.ts` verifies the original version and evidence inside the publishing transaction.
- `gate.ts` admits pending requests and decisions onto a Thread.
- `approved-commands.ts` runs what a person approved at most once and records its outcome. The archive of a Workspace waits for a command or call that still runs, and its end is recorded meanwhile; after a restart its outcome is unknown. Only a write that ends open work carries `whileArchiving`. A Workspace that is archiving refuses every other write.

Read the [source guide](../README.md) first.
