---
status: Accepted
id: worker_peer_tools_return_with_shared_sandbox
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 track T1 primary (6fea68ab) and track T6 permissions primary (416e6323)
ruling: "Sprint S8 enables several Workers in one Sandbox, fulfilling the condition in 20261223-worker_peer_tools_wait_for_shared_sandbox.md to restore work.peer.list and work.peer.read with per-call Agent-scoped thread.read checks"
discussion: "Sprint S8 (sprint-s8-shared-sandbox-1225): brief-sprint-s8-1225.md, design-s8-sharing-admission-1225.md section 5"
supersedes: worker_peer_tools_wait_for_shared_sandbox
---
# Peer visibility Tools return with shared Sandboxes under per-call Agent-scoped read checks

## Question

`docs/decisions/20261223-worker_peer_tools_wait_for_shared_sandbox.md` withheld `work.peer.list` and `work.peer.read` from `openkit-work` while one Sandbox ran at most one active Turn. Sprint S8 allows multiple concurrent Workers from distinct Threads of one Workspace to share one Sandbox. How must `work.peer.list` and `work.peer.read` be restored and authorized?

## Options

- Keep `work.peer.list` and `work.peer.read` withheld after shared Sandboxes land. Rejected because co-resident Workers need read-only awareness of sibling work in the same Sandbox as required by Sprint S8.
- Restore the earlier rc.4 projection that listed handles and runtime metadata for unreadable peers and checked only human Thread visibility. Rejected because `416e6323` and `design-s8-sharing-admission-1225.md` require live Agent-scoped `thread.read` authorization on every call and forbid exposing private or Policy-denied Threads by handle, id, name, or count.
- Offer `work.peer.list` and `work.peer.read` on `openkit-work` backed by `apps/nanocore/src/runtime/openkit-work-peers.ts`, resolving live Agent-scoped `thread.read` rights through `readerOf` on every call, omitting unauthorized peers completely from `work.peer.list`, and returning `peer_not_found` from `work.peer.read` for unknown, non-peer, private, or Policy-denied Threads. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P8, D-P13, and D-P15; `docs/core/sandbox.md` (`A-SBX-15`, `A-SBX-19`, `A-SBX-50`); `AGENTS.md` S-1 and Q-5.

## Choice

`openkit-work` offers `work.peer.list` (`work_peer_list`) and `work.peer.read` (`work_peer_read`) again. Each call re-authorizes the calling Worker and reads co-resident open participants (`claimed` or `closing`) in the caller's exact `sandbox_incarnation` from `nanohost.sqlite` (`listSandboxPeersForTurnOffMain`), deriving opaque Turn-scoped handles bound to `(callerTurnId, callerLaunchId, sandboxRuntimeId, peerParticipantId)`. Each peer's Thread is checked on every call through `readerOf` (combining person Workspace authority, Thread privacy, and Agent-scoped Workspace Policy via `closedThreadsOf` and `mayUseThread(..., 'thread.read', { agentId })`). Any peer whose Thread is private or denied to the calling Agent is omitted completely from `work.peer.list` (no handle, id, runtime, title, or count) and returns `peer_not_found` (`404`) from `work.peer.read` so existence cannot be probed. `work.peer.read` returns newest-first product Turns and visible Items through the caller's authorized History scope without granting control over the peer.

## Premises

1. Multiple Workers from distinct Threads of one Workspace can share one Sandbox incarnation in Sprint S8.
2. Workspace Policy can close a Thread to one Agent even when the responsible person can read that Thread, and Policy can change mid-Turn.

## Effects

- `apps/nanocore/src/runtime/openkit-work-peers.ts`: implements `work.peer.list` and `work.peer.read` with per-call live Agent-scoped `thread.read` checks.
- `apps/nanocore/src/runtime/openkit-work-tools.ts`: offers `work_peer_list` and `work_peer_read` on `openkit-work`.
- `apps/nanocore/src/storage/execution-turn-storage-ops.ts`: adds `listSandboxPeersForTurnOffMain` reading open co-resident peers in the caller's `sandbox_incarnation`.
- `apps/nanocore/src/storage/worker-tools.test.ts`: updates `A-POL-118` to expect `work_peer_list` and `work_peer_read` on `openkit-work`.

## Reasoning

Restoring peer visibility together with shared Sandboxes ensures the Tools return truthful co-resident information while closing the rc.4 metadata-leak gap by checking live Agent-scoped `thread.read` on every call and hiding denied or private Threads completely.
