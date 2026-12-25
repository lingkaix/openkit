---
status: Accepted
id: goal_intent_bound_grants
date: "2026-12-26"
level: L1
decider: Primary of track T6 (416e6323) and refusal seat (28e5fe96) for CLEAN-BASE-1222
ruling: "Approved design and refusal texts for gh-698 on 2026-12-25"
discussion: "temp/conv-r0b/clean-base-1222/design-gh-698-intent-bound-grants-1225.md; review by 416e6323 and S-8 confirmation by 28e5fe96"
supersedes: none
---
# Bind Goal Task continuations, steering, and Agent setup effects to the current approved Plan envelope

## Question

How should NanoCore keep delegated Goal Task continuations, running-Turn steering, post-approval Tool calls, Vault secrets, Codex Login delivery, and Sandbox network supply bound to the approved Plan envelope, Card and Task lifetime, and responsible human authority without adding a parallel grant engine or cutting off valid running work when intent is revised or a wider Plan is approved?

## Options

- Build a separate runtime grant ledger that snapshots Plan versions onto each Worker run and invalidates running work on every `goal.intent.revise` or Plan version increment. Rejected. `goal.intent.revise` preserves the approved commitment and `docs/core/work-model.md` states that a work-intent edit does not by itself stop a running Worker; a wider Plan must not cut off running work either, and a second grant store would violate `DA-3` and `Q-2`.
- Keep Plan checks only at initial Coordinator dispatch (`goal.task.dispatch`) and on waiting `isGiven` Turns, leaving continuations, steering, login, and Sandbox network outside the envelope. Rejected. Outcome-delivery continuations, human follow-ups, queued continuation recovery, steering, Codex Login delivery, and Sandbox network supply could then bypass Plan expiry, narrowed Plans, cancelled Cards, or responsible-human identity.
- Consolidate Goal Task envelope evaluation behind one shared scope reader (`readGoalTaskScopeInTx` / `goalTaskOperations.ops.scope`) and one shared evaluator (`whyGoalTaskEnvelopeRefuses` / `evaluateGoalTaskEnvelopeEffect` in `apps/nanocore/src/runtime/goal-task-plan.ts`), exposing Agent setup requirements (`vault.use`, `network.egress`) to the Coordinator through its internal `agent_list` tool and refusing missing setup rights at `goal.task.dispatch` and before launch. Chosen.

## Criteria

Engineering Doctrine `D-P6`, `D-P8`, and `D-P15`; `A-POL-91` through `A-POL-95`, `A-POL-104`, `A-POL-107`, `A-POL-118`, `A-SEC-1`, and `A-SEC-2`.

## Choice

1. **The Goal Task envelope.** Every Goal Task continuation, launch, running-Turn steering request, Tool check, post-approval Tool execution, Vault secret delivery, Codex Login delivery, and Sandbox network supply is judged against the currently approved Plan domain (`approvedDomain`, which returns `null` when the Goal stops or Plan `notAfter` expires), intersected with the Task's declared policy resources, active Card and Task state, and the current authority of the Goal's responsible human. A member or administrator who is not the responsible person cannot continue another person's Goal Task Thread (`403 goal_task_not_allowed` before any Turn exists), while reading and starting their own Task remain allowed. Stopping or ended Tasks and stopping or cancelled Cards reuse the existing `409 task_ended` and `409 card_cancelled` refusals at admission and launch, and force canonical denial (`domain: null`) inside the Policy Kernel for governed Worker effects.
2. **Why intent revision and Plan version numbers are not part of the running envelope.** `goal.intent.revise` preserves the approved commitment and does not take away Tools, secrets, logins, or network from a running Worker, nor does it block steering, continuations, or the execution of a granted approval. Similarly, approving a newer Plan is judged by what the new Plan grants rather than by its version identifier: a wider Plan preserves running work, continuations, and granted calls, while a narrower Plan that drops the Agent, a Task resource, or a required setup right immediately refuses them. The basis version check (`changed: 'plan' | 'intent'`) remains only for waiting Coordinator-dispatched work that has not yet started (`isGiven: true`).
3. **Agent setup rights (`vault.use` and `network.egress`) inside the Plan.** `resolveAgentRequiredPlanRights` and `resolveAgentOptionalPlanRights` in `apps/nanocore/src/agents/setup-resolver.ts` distinguish mandatory credential/login access (`vault.use`, without which the Worker cannot start) from optional Sandbox network egress (`network.egress`, which every shipped Agent declares for public registries/GitHub and which `worker-sandbox-policy.ts` cleanly strips to an offline Sandbox when not granted). Only the Coordinator's internal `agent_list` tool exposes `requiredPlanRights` and `optionalPlanRights` on each item (the public `agent.list` contract stays unchanged) so the Coordinator includes them in `goalDomain` for human approval when needed without forcing offline Goals to grant outbound network access. `whyPlanRefuses` refuses missing required setup rights (`vault.use`) at `goal.task.dispatch` and before launch (naming only missing rights, with missing-from-Plan taking precedence over a Task request that omitted the Workspace container) so active Goals from before this change get an actionable refusal rather than failing inside a started Sandbox. At runtime, `worker-supply.ts` intersects Sandbox network egress and Vault supply with the Goal envelope (keeping offline Goals strictly without Sandbox network endpoints), and `worker-login.ts` enforces `vault.use` inside the Goal envelope at both login planning and live `/worker-control/harness/login` acquisition.

## Premises

1. `goal.intent.revise` preserves the approved commitment and `docs/core/work-model.md` states that a work-intent edit does not by itself stop a running Worker.
2. No stored format, database schema, or public operation contract changes: `goalTaskOperations.ops.scope` is an internal Core-only storage read, and `requiredPlanRights` and `optionalPlanRights` appear only on the Coordinator's internal `agent_list` tool output while public `agent.list` stays unchanged.
3. Shipped Agents declare default `sandbox.network` rules while supporting offline Sandboxes (`additionalNetworkEndpoints: []`); refusing dispatch for omitted `network.egress` would force offline Goals to grant internet egress, whereas missing `vault.use` prevents a credential-bearing Worker from starting and must be refused at dispatch/launch.

## Effects

- `apps/nanocore/src/agents/setup-resolver.ts`
- `apps/nanocore/src/runtime/goal-task-operations.ts`
- `apps/nanocore/src/runtime/goal-task-plan.ts`
- `apps/nanocore/src/internal-agents/goal-task-tools.ts`
- `apps/nanocore/src/internal-agents/builtin-prompts.ts`
- `apps/nanocore/src/runtime/launch-permission.ts`
- `apps/nanocore/src/runtime/worker-outcome-delivery.ts`
- `apps/nanocore/src/runtime/turn-admission.ts`
- `apps/nanocore/src/conversation/worker-messages.ts`
- `apps/nanocore/src/runtime/turn-steer-operations.ts`
- `apps/nanocore/src/runtime/worker-tools.ts`
- `apps/nanocore/src/runtime/worker-secrets.ts`
- `apps/nanocore/src/runtime/worker-login.ts`
- `apps/nanocore/src/runtime/worker-supply.ts`
- `apps/nanocore/src/runtime/worker-turn-runner.ts`

## Reasoning

Keeping every Goal Task continuation, launch, steering, Tool, Vault secret, Codex Login, and Sandbox network check behind one shared scope reader and one shared envelope evaluator closes all eight enforcement gaps without introducing a second grant engine or parallel state (`DA-3`, `Q-2`). Judging running work and continuations by what the current approved Plan grants (rather than by Plan version number or intent revision) preserves natural steering and Plan widening while guaranteeing immediate fail-closed denial whenever a Plan expires, narrows, loses responsible-human authority, or stops at its Card or Task. Exposing `requiredPlanRights` on the Coordinator's internal `agent_list` tool and checking setup rights in `whyPlanRefuses` ensures the human sees `vault.use` and `network.egress` in the Plan they approve and fails early at `goal.task.dispatch` rather than inside a started Sandbox.
