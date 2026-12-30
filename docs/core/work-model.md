---
status: Accepted
---
# Work Model

This document owns how OpenKit work appears to users and product surfaces and the Core workflow mechanisms used to coordinate worker-agent work.

It projects the canonical Core model without redefining root concepts, protocol records, App API shapes, UI components, storage, runtime behavior, or agent-native protocols. This document does not own agent runtime substrate, Sandbox participant continuity, agent supply, agent capability routing, protocol record schemas, the remote MCP entry's interface behavior, Skill implementation, App API endpoints, storage schemas, or agent-private task graphs. The loop that runs an internal role is implementation; this document owns only the durable workflow mechanisms around it.

`Agent Workflow` is the Core-owned mechanism layer for composing planned, bounded, reviewable, resumable worker-agent work.

## Purpose

OpenKit is a workspace for delegating real work to agents.

Users should be able to ask quick questions, delegate bounded tasks or durable goals, watch progress, intervene through explicit human-attention kinds, collaborate precisely against work resources, and preserve useful outputs and knowledge.

OpenKit should not force every workspace, user, Skill, automation, or future product surface into one fixed workflow.

Core should instead provide stable workflow mechanisms that can be composed into different workflow modes and recipes.

Those mechanisms let OpenKit move from intent or objective to planning, bounded worker execution, human attention, review, retry, refinement, acceptance, stop, and closeout without introducing a vague `TaskRun` layer or hiding product state inside agent-private loops.

The work model uses the same backbone as the core protocol:

```text
Workspace -> Thread -> Turn -> Item[]
```

Agent workflow organizes that backbone into reusable mechanisms.

Goal Mode is OpenKit's default workflow setup over those mechanisms: the person keeps the intent and grants human delegation on the Goal, work lives on a living board of durable cards, optional board change batches may request approval, and the Coordinator admits ordinary Tasks within that delegation. [Remote MCP Loop Projection](#remote-mcp-loop-projection) states the entry rule. That setup is optimized for low-configuration, reviewable worker-agent work, but it is not the only valid workflow shape. [Architecture](architecture.md#app-and-channel) owns the App and Channel boundary.

## Principles

- Delegation is the default posture, precise collaboration is available on demand, and governance remains visible throughout.
- Product surfaces should make work understandable without requiring users to understand Sandbox participants, runtime handles, storage layout, or adapter internals.
- Product-facing terms such as task, job, goal, deliverable, review, redo, and refinement must map to their owning durable records instead of creating parallel truth.
- The thread narrative and ordered Item history remain the user-visible source of truth even when surfaces group, summarize, or highlight work.
- Quick reply, delegated work, long-running goals, grounded collaboration, and human attention must preserve the same Core backbone.
- An explicit interruption or uncertain external outcome is a legitimate work state when Core cannot safely prove continuation or completion. The product should preserve prior history, explain what is known, and offer only the inspect or new-attempt actions authorized by the owning workflow.
- Mechanisms come first, modes come second. Core should stabilize primitives that many workflows can reuse before treating one product mode as canonical.
- Core owns workflow truth. Worker agents may execute work, and entries may operate the workflow, but durable workflow state belongs to Core.
- Default setup is not a universal model. Goal Mode, one-step loops, Action Center projections, artifacts, and evidence bundles form the current recommended setup, not the definition of all agent workflows.
- Keep the default backbone small. Use workspace, thread, turn, item, artifact, approval, and Sandbox participant records before promoting richer workflow objects.
- Move work forward in bounded, reviewable steps. A worker step should produce observable items, artifacts, evidence, pending human attention, or a terminal state before the next step begins.
- Deliver the accepted worker request itself. A Turn-owned worker input must preserve the exact Coordinator-composed request; routing summaries, dashboard projections, context summaries, and checkpoints cannot substitute for that request or prove its delivery.
- Keep human decisions explicit. Delegation, board change approval, user input, sensitive action approval, review, retry, refinement, acceptance, pause, and stop decisions must be visible and auditable.
- Treat entries as projections. Web UI, desktop apps, automations, and future integrations may operate the same workflow mechanisms, but they do not redefine them. [Remote MCP Loop Projection](#remote-mcp-loop-projection) states the remote MCP and administrator CLI rule.
- Keep agent-private loops private until Core needs them. Tool retries, model self-reflection, private planner traces, and runtime-native task graphs should not become core records unless Core must schedule, retry, show, approve, audit, or attach artifacts to them.
- Avoid a `Core Agent` concept by default. Workflow orchestration is a Core responsibility, not a separate canonical agent unless a future design proves that abstraction is necessary.
- Delegated work is a tree, not a mesh. Threads are its nodes and delegations its edges. Control, such as dispatching work, answering a pending request, or cancelling, flows only between a parent and its child through Core. Each scope has one director. A person directs a Task. The Goal Coordinator directs a Goal. Worker execution is always a leaf: a worker cannot spawn Threads, start other workers, or control a sibling (A-COM-33 in [Communication](communication.md)). Read-only views of peers create no control edge.

## Canonical Terms

`Agent Workflow` is the Core-owned mechanism layer for composing planned, bounded, reviewable worker-agent work inside a workspace and thread.

`Workflow Mechanism` is a reusable Core primitive for workflow composition, such as intent, objective, phase, plan, bounded step, gate, decision, evidence, checkpoint, context compaction, handoff, retry, or refinement.

`Workflow Mode` is a named composition of workflow mechanisms for a recognizable way of doing work.

`Workflow Recipe` is an operational sequence or template that guides how a workflow mode should be used.

`Default Workflow Setup` is OpenKit's built-in low-configuration composition for reviewable worker-agent work.

`Intent` is the user, system, automation, or integration input that starts or steers work.

`Objective` is the desired outcome that gives a workflow direction and a stop condition.

`Phase` is a named workflow segment such as planning, execution, review, recovery, refinement, or closeout.

`Plan` is a reviewable proposed path for satisfying an objective.

`Planning Phase` is the part of an agent workflow where Core, a coordinator, a planner, or a worker proposes or updates a plan before execution continues.

`Plan Approval` is the human or policy decision that authorizes a plan to move into worker execution.

`Bounded Step` is one Core-authorized unit of worker-agent progress that must return control to Core with observable state before another step is run.

`Workflow Loop` is the repeated operating pattern of reading state, deciding the next allowed action, running at most one bounded step, collecting evidence, surfacing gates, and deciding whether to continue, retry, refine, accept, or stop.

`Gate` is a workflow pause that requires a decision before work can continue safely.

`Human Attention Gate` is a gate that requires a human decision, answer, review, approval, or recovery choice.

`Review Gate` is a gate where work output, artifacts, evidence, or a plan is evaluated before acceptance or continuation.

`Decision` is a recorded choice that changes what the workflow may do next.

`Checkpoint` is a resumable workflow point that records enough state to continue, recover, retry, or explain the current position.

`Context Compaction` is the workflow mechanism for reducing prior history, workflow state, selected knowledge, evidence, and constraints into a smaller resumable or worker-usable context representation.

`Stop Condition` is the explicit condition that determines when a workflow is complete, blocked, rejected, or intentionally paused.

`Workflow Evidence` is the item-backed, artifact-backed, review-backed, checkpoint-backed, or external-check-backed material used to decide whether the workflow may continue or close. Audit may project or reference that evidence, but an audit row does not authorize progression, recovery, or terminalization.

`Goal Mode` is defined in [Product Modes](#product-modes). See [Default Workflow Setup](#default-workflow-setup) for the current built-in setup.

## Boundaries And Non-Goals

This document owns:

- user-facing work vocabulary, product modes, human-attention kinds, grounded collaboration, deliverables, and active/long-running work semantics
- reusable workflow mechanisms for Core-led worker-agent work
- workflow mode and recipe composition boundaries
- default workflow setup semantics
- living-board planning and human delegation as workflow mechanisms, ordinary bounded Tasks, gate, decision, evidence, checkpoint, context compaction, handoff, retry, refinement, stop, and closeout semantics. This document does not own the Goal record or the person's approval record.
- the relationship between workflow mechanisms, current Goal Mode, worker execution, artifacts, evidence, and review. [Remote MCP Loop Projection](#remote-mcp-loop-projection) states the entry rule
- the rule that prevents premature `TaskRun`-style core concepts
- the concept-level meanings of `Judgement Grounding`, `Judgement`, `Candidate Set`, and `Improvement Input` as the human ground truth for improvement

This document does not own:

- agent, runtime, turn assignment, and runtime lifecycle semantics, which belong to `runtime-model.md`
- Worker continuity and replacement, which belong to `runtime-model.md`
- agent catalogs, setup contracts, and profile supply, which belong to `agent-supply.md`
- LLM, MCP, tool, network, credential, context, usage, and rate-limit supply for worker agents, which belongs to `mediation.md`
- protocol schemas, commands, events, and public lifecycle projections, which belong to `protocol.md` and `communication.md`; durable lifecycle state sets belong to `lifecycle-contract.json`
- Action Center response fields, entry operation arguments, Skill file contents, Web UI components, database tables, or route paths
- agent-private planning, hidden chain-of-thought, tool retry traces, runtime-native task graphs, or provider-native workflow representations
- a single mandatory workflow shape that every user or workspace must follow

## Product Projection

Core Concepts owns the canonical meanings of Workspace, Thread, Turn, Item, Artifact, ApprovalRequest, Channel, and TriggerSource. Product surfaces project them as follows:

- Workspace establishes the current work scope, defaults, authority, and visible resources.
- Thread is the durable narrative for resuming, reviewing, searching, and explaining related work.
- Turns make execution progress and boundaries understandable without exposing runtime internals.
- Items supply the ordered history from which visible messages, status, decisions, reviews, and outputs are projected.

- A product projection MAY summarize or reorganize these records. It MUST preserve their identity, order, lineage, and owning authority, and it MUST NOT independently accept, apply, recover, or terminalize work. (`A-WRK-1`; tier 1; enforced by: review)

Server work can use a Server-owned Thread under [Core Concepts](core-concepts.md#thread). Its narrative, Turns and Items retain the same product meaning. It does not appear as work owned by a Workspace.

- Parallel work of Workers MUST appear as related execution Threads that are linked from the originating or Coordinator Thread, and MUST NOT appear as several agents that write inside one Thread. (`A-WRK-2`; tier 2; enforced by: review)

Product surfaces keep worker Items in the execution narrative that produced them instead of interleaving several agents' work into one conversation, while still making status, results, evidence, and navigation understandable from the parent surface.

## Mechanism Layer

Use existing records first:

- thread for durable work container
- turn for agent-bound execution unit
- item for observable history
- artifact for durable outputs
- approval request for human decisions
- the Thread report for runtime continuity

The reusable mechanism flow is:

```text
intent or objective
  -> workflow mode or recipe
  -> phase
  -> plan or direct step
  -> gate or decision when required
  -> bounded worker step
  -> items, artifacts, evidence, audit projections
  -> checkpoint or context compaction when needed
  -> continue, refine, retry, handoff, pause, block, accept, or close
```

Agent Workflow keeps the `Workspace -> Thread -> Turn -> Item[]` backbone, which is A-CON-5 in [Core Concepts](core-concepts.md#work-backbone).

- Core MUST remain the source of truth for workflow mechanisms, the state of a workflow mode, gates, decisions, checkpoints, artifacts, evidence, and terminal workflow decisions. A Worker agent MUST NOT be treated as the canonical owner of workflow state because it executed a step. (`A-WRK-3`; tier 1; enforced by: review)

A workflow mode may use all of these mechanisms or only a subset. A small workflow may skip explicit planning. A high-risk workflow may require plan approval, review gates, evidence collection, and explicit closeout.

## Relationship To TaskRun

OpenKit does not use `TaskRun` as a default core concept.

- Agent-private graphs, traces, retries, and hidden reasoning MUST NOT become core records unless Core needs them for scheduling, retry, visibility, approval, audit, artifact lineage, or recovery. (`A-WRK-4`; tier 2; enforced by: review)

## Personal Workspace

As a convenience, the system creates a personal Workspace for a User who may create Workspaces. Core does not require one: a deployment may turn this default off, and a User restricted from Workspace creation gets none. A personal Workspace is an ordinary Workspace with Task, Goal, Artifact, Sandbox, repository, and data-source capability under their existing owners. Ordinary work in it follows its ordinary owners, without a restriction that exists only because the Workspace is personal.

- A personal Workspace MUST stay with its owner only and MUST NOT accept another member. (`A-WRK-36`; tier 1; enforced by: review)

User Memory belongs to the User independently of the personal Workspace.

Exact kinds, provisioning, migration, and client selection belong to implementation-facing contracts.

## Personal Assistant And Shared Work

Core Assistant is the user's Personal Assistant across eligible work contexts. It uses shared internal runtime machinery while maintaining private conversation and personally owned Memory. Workspace capabilities, configuration and information remain governed resources selected on demand; personalization does not widen authority.

Each `(User, Workspace)` has one private Assistant Timeline. Users cannot create additional private chat Threads. Management dialogue retains its separate private entry. Task and Goal narratives are Workspace-shared, including their execution Threads and eligible results. A private project Thread remains Workspace-owned with a narrower audience; persistent personal Memory is independently User-owned. Other members do not gain private conversation access merely through Workspace membership. A currently usable administrator credential is eligible under the administrator eligibility rule in `docs/core/policy.md`.

Users may explicitly publish selected personal conversation material to a shared discussion or formal task. Handoff identifies the receiving Workspace and exact disclosed brief/inputs; private history, personal Memory and hidden provider context are not implicitly copied. Shared effects and their eligible audit remain visible according to their resource owner, without publishing the private discussion. A shared card never delegates the original caller's privileges to its reader. Visibility and notification prominence are separate: full shared work can remain inspectable while attention surfaces emphasize decisions, progress and outcomes.

Chat has no special result-card mechanism or proactive completion response. The Assistant dispatches requested work and answers status/result questions when the User asks. Existing Thread and Item projections expose that work.

A team Workspace does not offer a directly created shared Chat Thread. The Core Assistant is the only agent of a shared conversation and acts as a Workspace role, without personal Memory, private Timeline input, or administration Tools. Each shared conversation has its own rolling context and uses the addressing member's authority. Whole-audience source admission and linked Task/Goal handoffs retain their existing boundaries.

## Internal Role Collaboration

Agent Workflow coordinates internal Core roles without turning those roles into user-selectable worker agents.

[Architecture](architecture.md#internal-core-roles) owns the internal role table.

The Core Assistant may handle quick replies, clarification, simple state reads, and triage.

- The Core Assistant MUST NOT directly call Worker agents for work that is not trivial. When a request becomes bounded worker work, it SHOULD hand the workflow to the Workflow Coordinator. (`A-WRK-5`; tier 1; enforced by: review)

When the request becomes a Goal, it calls the Goal owner's create operation.

The Assistant chooses conversational mode within its admitted authority. Workflow Coordinator accepts only trusted explicit Task delegation, selects an eligible worker and composes the exact request without semantic reclassification; its outcomes are `worker_turn` and `blocked`. The mode service derives entry intent from the operation or accepted handoff, never from prose, and validates and applies effects under the existing admission and safety owners. Workflow Coordinator does not own Goal truth, a Goal board or delegation, or a Goal stop. It does not persist mode state, execute progression effects, or materialize and deliver worker context. The owning workflow boundary performs those effects through Core-owned records and services.

The Knowledge Manager owns knowledge retrieval support and knowledge maintenance. Before a bounded step, the owning workflow boundary may ask the Knowledge Manager for relevant knowledge or source material and supply the authorized result to the Workflow Coordinator. The Knowledge Manager returns source-traceable material, exclusions, uncertainty, or proposals; the Workflow Coordinator owns semantic inclusion and composition, while the workflow boundary owns persistence, materialization, and delivery.

- The execution of a workflow MUST NOT bypass the Knowledge Manager or the Knowledge boundary that Core governs when the context of a Worker needs reusable Knowledge. (`A-WRK-6`; tier 1; enforced by: review)
- The Knowledge Manager MUST NOT own the whole workflow of a Task. (`A-WRK-7`; tier 1; enforced by: review)

What the Knowledge Manager may publish without a human, and how selected Knowledge reaches a Worker, are the rules of [Knowledge](knowledge.md) (A-KNW-6 and A-KNW-17).

Worker agents request additional knowledge through the MCP capability plane. Knowledge ask and tell use that plane and CapabilityCall evidence, and they route through the Knowledge Manager rather than letting the worker read the Knowledge Store directly. Full content-delivery acceptance remains separate. A selected Knowledge reference becomes worker-visible only when Core explicitly binds it into the worker input or a materialized Context Package; selection alone does not imply delivery.

`Context Package` is a data projection owned by `knowledge.md` and projected into workflow. It is not a separate Internal Core Role. The Knowledge Manager prepares knowledge-derived material, the Workflow Coordinator composes the semantic worker context for the specific step, and the owning workflow boundary persists, materializes, and delivers that context.

The future Task Evaluator may review task outcomes, workflow or Skill updates, test evidence, verification results, and measured improvement before changes are accepted. Until its evaluation model is designed, it remains a placeholder role rather than a required workflow mechanism.

## Product Modes

Product modes are user-facing projections over the same Core work backbone.

| Mode | Stable product boundary |
| --- | --- |
| Chat Mode | Immediate answers, clarification, and lightweight state lookup inside Core. It does not start worker execution unless an explicit visible handoff enters another mode. |
| Task Mode | Bounded, near-term delegated work with worker execution when needed. It does not require plan negotiation by default and escalates when work becomes multi-step, ambiguous, high-risk, multi-agent, or long-running. |
| Goal Mode | One continuous outcome. The person states the outcome, living board cards, and human delegation, approves board change batches under the Goal approval policy, and accepts an evidence-backed completion. A Coordinator admits ordinary Tasks under that live delegation. The board is a projection over durable cards and change history. There is no invisible autonomous loop. |
| Plan Mode | A product label for planning-heavy interaction. It does not require every workflow to begin with a plan or create a separate runtime. |

- Chat Mode MUST NOT hide the execution of a Worker. Entry into Task Mode or Goal Mode MUST be explicit in Thread history, and each transition between modes MUST stay visible there. (`A-WRK-8`; tier 1; enforced by: review)
- Task Mode MUST remain bounded delegated work. Goal Mode MUST remain one durable outcome, and its completion is the decision of a human. (`A-WRK-9`; tier 1; enforced by: `apps/nanocore/src/goals/goal-coordinator.test.ts` case "A-FLT-58: only a person ends a Goal as complete, and only by the exact result that still holds", review)
- A product action that delegates new work to a Worker MUST create a Task execution Thread and MUST NOT create a parallel task lifecycle. (`A-WRK-10`; tier 2; enforced by: review)
- Under A-POL-53 in [Policy](policy.md), a Goal MUST project one board for every active member and eligible administrator, while a Worker's view is bounded to its Task scope (A-POL-91 in [Policy](policy.md)). An attachment that later becomes unavailable MUST count for nothing in readiness, results, or approval without reviving an older result or reopening a finished Goal; a pending request citing it stays visible, refuses approval when it depends on what is gone, and MAY always be declined. (`A-WRK-37`; tier 1; enforced by: `apps/nanocore/src/contract/a-goal-projects-every-exit.test.ts` cases "every Workspace member and eligible administrator reads the same Goal board and graph including Goal-scoped Knowledge pages, while a non-member gets nothing", "marks a later-narrowed attachment as no longer available uniformly for all members, blocks start and revival, preserves finished Goals, and allows declining pending requests", "keeps an existing restricted Goal closed to unnamed readers, refuses new links until lifted, and still allows named readers to read, stop, and complete", and "bounds a Worker to its Task scope on Goal reads and graphs and returns concise receipts from Worker Goal writes", review)

Task Mode is a non-trivial work path. It should route to a Workflow Coordinator and use bounded worker steps when worker-agent execution is required. A Task is its Thread and all of its Turns. A pending request's outcome, a later user message, or, when the Task was admitted under a Goal, an authorized Coordinator request, continues the same Task on a new Turn. Standalone Task Mode does not gain a loop.

Core should keep the routing decision explicit enough to explain why a request stayed in quick reply or moved into worker-agent workflow.

An entry may operate Goal Mode. [Remote MCP Loop Projection](#remote-mcp-loop-projection) states that rule. NanoCore remains the source of truth for Goal state.

The Goal is one continuous outcome, its durable living-board cards, human delegations, and change history. Records outside that ownership stay usable.

## Workflow Modes And Recipes

A workflow mode is a named composition of mechanisms.

OpenKit may provide built-in modes, and future workspaces, Skills, automations, or templates may define their own modes when the authoring model is stable.

A workflow recipe is the operating playbook for a mode. It may define the expected phase order, default gates, required evidence, retry policy, review policy, stop condition, and guidance for each entry.

- A workflow mode or a recipe MUST compose mechanisms that Core owns. It MUST NOT bypass that ownership or make state that is local to an entry or private to an agent the source of truth of the product. (`A-WRK-11`; tier 1; enforced by: review)

## Default Workflow Setup

The current default workflow setup is:

```text
Goal Mode
  + a living board of cards and human delegation on the Goal
  + ordinary Tasks admitted within that delegation
  + board change proposals for what lies outside that delegation
  + completion only by a person's acceptance
  + Action Center projections for human attention
  + artifacts and evidence bundles
  + remote MCP guide as an entry. See Remote MCP Loop Projection.
```

This setup is recommended when the user wants reviewable worker-agent work without custom workflow configuration.

The built-in default setup combines a living board of cards and human delegation on a Goal, ordinary Tasks admitted within that delegation, board change proposals, Action Center projections, artifacts, evidence bundles, and workspace review and apply records. [Remote MCP Loop Projection](#remote-mcp-loop-projection) states the entry rule. Its entries follow the [App and Channel boundary](architecture.md#app-and-channel). The delegation is a person's decision, and no Task starts without it. A Task inside it needs no approval of its own. A change outside it, the completion of the Goal and each external effect that Policy reserves still need their own decision.

That setup is a recommended composition of Core workflow mechanisms, not the definition of Agent Workflow itself.

Future workflows may reuse these mechanisms only after an accepted contract names their owner, lifecycle, failure semantics, and verification. The examples of research, maintenance, batch, multi-agent review, automation, or user-defined workflows do not authorize new records, modes, runtimes, or product surfaces.

User-defined workflow modes and workflow recipes should be promoted only after real workflows prove the need.

Use thread, turn, item, artifact, approval, Sandbox participant, goal, review, and evidence records where they already express the workflow.

Workflow mechanisms become stable protocol records only when App API projections cannot preserve ordering, recovery, audit, or interoperability semantics.

User-defined workflow modes, recipes, templates, and Task Evaluator behavior are not core primitives until promoted by a stable core update.

## Remote MCP Loop Projection

Remote MCP and the administrator CLI can operate Agent Workflow mechanisms through governed public NanoCore contracts.

The remote MCP guide provides setup guidance, safe workflow policy, operation ordering, review expectations, and recovery playbooks alongside bounded operation discovery.

- An entry, including remote MCP and the administrator CLI, does not own workflow state. It MUST NOT bypass workflow mechanisms that Core owns, approval gates, user-input gates, artifacts, evidence, repository readiness when a Git source is selected, human decisions, or Action Center projections of the App API. (`A-WRK-12`; tier 1; enforced by: review)
- An entry MUST NOT advance workflow state by directly changing internals of the worker runtime, internals of the storage, or state that is private to an agent. (`A-WRK-13`; tier 1; enforced by: review)

The bundled CLI is a deterministic entry over public Core or App API contracts. Worker-side MCP capability supply belongs to Mediation.

An entry does not advance a Goal by a step. Remote MCP uses the same operations. The operator CLI is the administrator entry. The remote MCP guide's loop guidance is a workflow recipe for worker work in the default setup. It should drive one bounded worker step at a time, read workflow state after each step, present evidence, and ask the human before continuing when a gate or external side effect is involved.

## Planning

Planning is a mechanism, not a mandatory global mode.

A workflow mode may require a planning phase, skip planning for trivial work, or use planning only after the workflow becomes risky or ambiguous.

Products or entries may call a planning-heavy interaction Plan Mode when it helps users understand the experience, but `Planning Phase` is the stable core concept unless a later design promotes Plan Mode as a separate workflow mode.

Planning may ask the user questions, present alternatives, request scope clarification, estimate risk, or propose step boundaries.

Planning should be reviewable when it controls non-trivial work.

## Bounded Worker Steps

A bounded step is the unit of worker-agent progress that Core authorizes inside an agent workflow.

A bounded step should have:

- workflow mode or recipe context
- objective or phase context
- selected agent supply and runtime setup
- effective capability and permission constraints
- a clear step objective
- a maximum scope, budget, or stop condition
- expected evidence or artifact output when applicable
- a return path to Core with status and observations

- A bounded step MUST NOT hide an unbounded worker loop behind one product action. It MUST return an observable status to Core before the next bounded step runs, and Core SHOULD first read the resulting Items, artifacts, evidence, pending gates, audit projections, and checkpoint state. (`A-WRK-14`; tier 2; enforced by: review)
- Once a workflow accepts an immutable execution request, that accepted record MUST own every fact of the worker request that is specific to the task. A coordinator, an entry, a caller payload, a default, or a mutable projection MUST NOT replace or reconstruct those accepted facts. (`A-WRK-15`; tier 1; enforced by: `apps/nanocore/src/contract/a-goal-accepts-only-current-deliveries.test.ts` case "A-WRK-15/A-WRK-20: an Agent cannot accept its own delivery through another reviewer Thread but a person can", review)

## Active Work Semantics

| Product term | Stable product meaning |
| --- | --- |
| Steering | User direction during active work. The product must show the exact accepted or rejected outcome proved by the owning delivery contract; a projection must not claim delivery, interruption, or follow-up on its own. |
| Review | Evaluation by a user, another agent, or both. Review remains visible through normal Thread history, evidence, decisions, and outputs. |
| Redo | A replacement attempt that preserves the prior result and its history. |
| Refinement | A follow-up that keeps the prior result as context while requesting changes. |
| Handoff | A visible transfer of responsibility that explains why it happened, what context and constraints moved, and who or what acts next. |
| Context compact | A traceable summary used for continuation, handoff, retry, recovery, or worker execution without replacing its source history. |
| Interruption | A truthful stop when execution or its external outcome cannot be proved. It preserves the prior attempt and may require inspection or a new authorized Turn; it does not promise transparent resume or automatic repair. |

- Redo and refinement MUST create new traceable work and MUST NOT change or delete prior attempts. Refinement MUST explicitly carry the selected prior result as context. (`A-WRK-16`; tier 1; enforced by: `apps/nanocore/src/contract/a-goal-accepts-only-current-deliveries.test.ts` cases "A-WRK-16/A-WRK-18: a file-backed final answer supports review and indirect work; losing it blocks only its chain" and "A-WRK-16/A-WRK-18: each text dependency reaches its Worker and an edit invalidates the whole chain even after undo", `apps/nanocore/src/contract/a-goal-gives-work-to-a-worker.test.ts` case "A-WRK-16: a second Task on the same card keeps its new intent after the first Task ends", review)
- An accepted Steering Input MUST have one current owning delivery path and an authoritative outcome. If neither immediate receipt nor durable later delivery can be proved, the input MUST NOT be accepted as Steering Input or shown as delivered. (`A-WRK-17`; tier 1; enforced by: `apps/nanocore/src/contract/steering-tells-what-happened.test.ts` cases "is reported as the Worker took it, keeps that result, and is delivered once" and "keeps its result through a crash; one that was on its way needs an inspection and is not sent again", review)
- The work owner MUST commit the exact input before it acknowledges acceptance. Core MUST hold the dispatch when the owner cannot supply exactly the accepted content. (`A-WRK-18`; tier 1; enforced by: `apps/nanocore/src/contract/a-goal-accepts-only-current-deliveries.test.ts` cases "A-WRK-16/A-WRK-18: a file-backed final answer supports review and indirect work; losing it blocks only its chain" and "A-WRK-16/A-WRK-18: each text dependency reaches its Worker and an edit invalidates the whole chain even after undo", `apps/nanocore/src/conversation/files-with-a-message.contract.test.ts` case "A-WRK-18: a Goal Worker receives the original message and exact files kept by the receiving Task", review)
- An occurrence of a schedule, its request and its exact input MUST be stored together, and one occurrence MUST start at most one Turn. Before it submits a request again, recovery MUST look for the original request. (`A-WRK-19`; tier 1; enforced by: `apps/nanocore/src/storage/automation-storage-contract.test.ts` case "deciding checks: lost reply at creation, refusal without proof vs worker-proved refusal, cancelled before and after creation, and unknown-field guard preservation", review)
- Concurrent and replayed commands MUST stay bound to the Workspace, Thread, subject, and work lineage that were originally accepted. A newer current projection MUST NOT retarget them or create duplicate Turns, Items, decisions, or side effects. (`A-WRK-20`; tier 1; enforced by: `apps/nanocore/src/contract/one-request-has-one-effect.test.ts` cases "creates $name once when the same request arrives twice at the same time" and "refuses a different content for $name under a used request identity", review)
- After acceptance, a failure or a restart MUST leave work durably pending, explicitly interrupted or uncertain, or terminal under its owning records. Accepted input, decisions, lineage, and prior attempts MUST NOT be silently dropped, duplicated, or reconstructed from runtime memory or from a projection of the latest state. (`A-WRK-21`; tier 1; enforced by: `apps/nanocore/src/contract/steering-tells-what-happened.test.ts` case "keeps its result through a crash; one that was on its way needs an inspection and is not sent again", review)

Automatic recovery is not required when a safe path to inspect or to start a new attempt is explicit. That a failed mutation leaves no partial truth is A-FLT-58 in [Fault Tolerance](fault-tolerance.md).

The Workspace owns the input of its Threads, and the Server work service owns the input of Server work. Input stays with its owner while it waits. A refusal is recorded with its reason, and an uncertain result stays open until it is known. A dispatch requires proof that the owner published the work. The final content of a Turn is published once. The decision to contain or to withdraw a secret is stored even when its evidence can be stored only later.

Keep the original bytes through proved consumption or governed resolution, then apply ordinary retention. The [kernel obligation](runtime-model.md#scheduling-model) tracks the exact delivery and its proof. Public steer success continues to mean native acceptance for the addressed Turn. Proving consumption requires receiver read-back. An unsupported steer refuses before contact. Worker Pending Request delivery requires read-back.

## Context Compaction And Handoff

Context compaction is a workflow mechanism for continuing work without carrying the entire raw thread, runtime state, or source material forward.

It may be useful before long-running continuation, handoff, retry, recovery, worker restart, or context-limited execution.

- Review, handoff and context compaction MUST keep the work traceable to the prior Thread history and Artifacts. Context compaction MUST also keep the trace to the evidence, Knowledge Pages, source references, decisions, and checkpoints that justify the compacted context. (`A-WRK-22`; tier 2; enforced by: review)

When compaction captures runtime continuity, `runtime-model.md` owns the session and resume boundary.

When compaction promotes reusable learning, `knowledge.md` owns the resulting knowledge proposal or knowledge update.

When compaction prepares material for the next bounded step, the Workflow Coordinator owns semantic worker-context composition, the owning workflow boundary owns persistence, materialization, and delivery, and the Knowledge Manager supports knowledge-derived material.

Handoff is a workflow mechanism for moving work from one agent, profile, role, mode, or entry to another while preserving history and decision traceability.

A handoff should be item-backed, checkpoint-aware, and explicit about what context, evidence, constraints, and pending gates move forward.

## Long-Running Work

Long-running work must keep progress, pending attention, evidence, review state, and stop conditions visible without requiring users to understand runtime handles or backend snapshots.

Persistence and resumption must use owning durable records rather than hidden coordinator conversation memory or agent-private state.

When exact continuation cannot be proved, preserving an interrupted attempt and requiring a new authorized Turn is an acceptable product outcome. Retry must not overwrite the earlier attempt or imply that an uncertain external effect did not occur.

## Human Attention

Human attention is any state the product should surface because human authorization, information, correction, review, or awareness is useful.

OpenKit uses four human-attention kinds:

| Kind | Stable product meaning |
| --- | --- |
| Approval Gate | A pending authorization decision for safety, policy, budget, credential use, irreversible operations, or external side effects. The governed effect waits for it; a blocking requesting Turn enters `Waiting`. |
| Elicitation Gate | A pending answer to a question, missing input, planning choice, or recovery choice. It is not authorization. |
| Steering Input | Non-terminal user input that corrects or extends active work only through a delivery contract accepted by the owning workflow. Unsupported active-work input is rejected rather than assigned an inferred delivery behavior. A Goal work-intent edit is recorded on the Goal and does not by itself change a running worker. |
| Review And Acceptance | Human or agent evaluation of plans, artifacts, diffs, knowledge proposals, evidence, or outcomes that may lead to acceptance, refinement, redo, rejection, deferral, escalation, or stop. |

Only Approval Gate and Elicitation Gate are pending human requests. When a step requests a blocking Gate, the Turn enters `Waiting`; approval or a continuable denial returns it to `Queued`, gate expiry fails it, and cancellation cancels it. A Gate carries an expiry bounded by its Turn deadline. Its outcome re-enters the same Turn when the lifecycle contract requeues it, as `docs/core/protocol.md` defines. The four kinds may compose without becoming four new Core objects or a parallel workflow engine.

Action Center is a product and App API projection over pending human attention across these kinds. Board change approval and completion acceptance appear as pending requests. It helps users find required attention.

- Human attention MUST use the four kinds. Action Center MUST NOT become a new authority or replace the Thread narrative, the Item history, or the owning decision records. (`A-WRK-23`; tier 1; enforced by: review)
- A human decision MUST be represented through visible workflow state, approval records, user-input records, review records, or other promoted projections of human attention. (`A-WRK-24`; tier 1; enforced by: review)

Concrete gate fields, Item types, delivery policies, row kinds, actions, and API shapes belong to implementation-facing contracts.

## Gates, Decisions, And Evidence

Gates are part of workflow composition.

An agent workflow may wait for the following. A pending approval or user-input request makes the governed effect wait; a blocking human Gate also moves the raising Turn to `Waiting` under the lifecycle contract:

- plan approval
- sensitive action approval
- user input or clarification
- artifact review
- workflow or mode-specific review
- budget or quota decision
- recovery choice after failure
- acceptance, rejection, retry, or refinement

The canonical workflow state remains item-backed, objective-backed, approval-backed, artifact-backed, review-backed, evidence-backed, and checkpoint-backed records owned by Core.

- Audit records are derived projections of evidence and MUST NOT become workflow authority. (`A-WRK-25`; tier 1; enforced by: review)

## Conversation And Grounded Collaboration

Conversation is the narrative and coordination layer. When a product surface knows the exact resource, revision or freshness point, location, candidate, or bounded value under discussion, it should preserve that grounding instead of forcing the user or agent to reconstruct it from prose.

A conversation composer may let the user choose an applicable internal Core role, Agent supply and profile, logical model preference, and referenced Artifact or uploaded resource before submission. Those are product selections over their existing owners: the composer is not a provider router, runtime scheduler, attachment store, Sandbox participant picker, or workflow authority.

- The controls for the conversation target and for the logical model MUST stay independent product selections. They MUST NOT expose or derive Provider routes, account slots, Sandbox participants, Harnesses, Sandboxes, RuntimeTargets, or native processes. (`A-WRK-26`; tier 2; enforced by: review)

Choosing an existing Worker continues the Thread that owns the current participant.

- Grounded collaboration MUST keep the exact context of subject and version through the owning records. It MUST go through ordinary input, Steering Input, Review And Acceptance, Elicitation Gate, or Approval Gate, and it MUST NOT create a global strong-interaction mode, a universal Resource entity, a universal Artifact model, or a hidden feedback log. (`A-WRK-27`; tier 2; enforced by: review)

Product terms such as compare, select, annotate, adjust, patch, accept, reject, and redo describe intent. Exact Work Resource Classes, payload envelopes, locators, revision handling, delivery receipts, conflict checks, and editor controls belong to implementation-facing contracts.

## Agent Visibility

Product surfaces may show the selected Agent, current work status, product-safe runtime availability, and effective capability and Sandbox summaries when those details help users understand responsibility or risk.

Worker inventory can show participant state and Turn occupancy.

- Product surfaces MUST express the continuity of a conversation as continuing a Thread or creating a new Thread. They MUST NOT offer a Sandbox participant or a native handle for selection to resume a conversation. (`A-WRK-28`; tier 2; enforced by: review)
- Product surfaces MUST NOT expose raw adapter internals, process handles, provider payloads, diagnostics that contain secrets, or hidden task graphs that are private to an Agent as normal user concepts. (`A-WRK-29`; tier 1; enforced by: review)

## Artifacts And Deliverables

Product surfaces present an Artifact as a durable user-visible output that can be inspected, reused, exported, or referenced later. Artifact is an output role, not the universal identity for every editable material, source, external record, or piece of feedback. An Artifact reaches people without membership or administrator authority only through an [External Share](policy.md#external-shares).

When work creates or changes an Artifact, that change stands in the ordered Item history with its Workspace, Thread, Turn, and Item lineage. A-PRT-81 and A-PRT-82 in [Protocol](protocol.md) state this rule. They also state when an import or a registration may have no Thread and Turn, and that it does not pose as the work output of a user or an agent.

- Artifact indexes, read models, and byte stores MUST NOT become a competing work log. (`A-WRK-30`; tier 2; enforced by: review)
- An imported or registered Artifact MUST stay visibly imported or registered. (`A-WRK-31`; tier 1; enforced by: review)

Deliverable, task, job, and goal are product-facing terms. A Deliverable normally projects one or more Artifacts plus Item-backed status or summary, and none of these labels creates parallel durable truth.

## Judgement Grounding

`Judgement Grounding` converts a human judgement into Agent input that is precise, localized, executable, and replayable. A person directs work by an assessment, a correction, or a selection on an exact target. The person does not have to restate that judgement in prose. General annotation and compare-driven feedback are not part of this contract.

The four properties have these meanings:

- Precise: the judgement names one exact target. The target is one exact version, one exact range in one exact revision, or one immutable Candidate Set.
- Localized: when the judgement applies to a part of a resource, the target names that bounded part and retains its original content.
- Executable: the accepted forms are assessment, correction, and selection.
- Replayable: an accepted Judgement is immutable and retains its exact target and typed choice. A later step, a review, or an evaluation reads the same input after restart and after Workspace export.

A Judgement starts no work. Other Judgement kinds than a selection become Agent input only through their owning contract.

- A Judgement MUST name one exact target. (`A-WRK-32`; tier 2; enforced by: `apps/nanocore/src/storage/evaluation.contract.test.ts` case "supports candidate-set create/list/read/select and judgement-add across all three targets over HTTP with replay, conflict after expiry/pruning, file-digest enforcement, restart durability, and archive refusal", review)
- An explicit next-step submission that uses a selected candidate MUST pin that exact Artifact version. A later Judgement or a newer version MUST NOT change an input that a step already pinned. When the pinned content is missing or current admission fails, Core MUST block that input, and it MUST NOT substitute another candidate or version. (`A-WRK-33`; tier 1; enforced by: review)

Judgement Grounding uses the existing records and the four human-attention kinds. It adds no interaction kind, feedback log, workflow object, or universal Resource model. [Conversation And Grounded Collaboration](#conversation-and-grounded-collaboration) owns the product projection.

## Judgement And Candidate Set

Human judgement on exact outputs and candidate selection provide the basis for improvement through ordinary work.

A `Judgement` records one human assessment of one exact target. It retains the authenticated actor, server-recorded time, request identity, kind, choice and optional note. The closed kinds are `accept`, `reject`, `correct`, `select` and `rate`. A judgement is immutable after acceptance. A later judgement preserves the earlier assessment rather than editing it. A judgement does not independently accept a proposal, change content or authorize an effect.

A `Candidate Set` retains an ordered collection of at least two distinct exact Artifact-version references from one Workspace. Each reference includes its content digest. The set also retains its creator and creation time. Its identity and membership are immutable. A different membership creates a different set. A human selects one member through an attributable `select` judgement. Selection alone starts no work.

Candidates come from ordinary work under the existing Thread and Turn rules. One Thread has no simultaneous Turns. A request for several candidates runs as parallel work in separate Threads, or as repeated work with the same configuration or with a different Skill version, model, or prompt. Each candidate is an exact Artifact version that its own execution produced. The Candidate Set records those versions after they exist. The configuration that produced a candidate is descriptive provenance and grants no authority.

- Candidate production and improvement MUST use the existing work records. They MUST NOT add a workflow mechanism, a run object, a strategy record, or a second ledger. (`A-WRK-34`; tier 2; enforced by: review)

### Improvement Inputs

An `Improvement Input` is a retained record that an improvement proposal may cite. A proposal reads it through the owner of the record. No second ledger exists. A missing input stays a recorded gap and is never reconstructed. An input grants no authority. The contract of the proposal owner decides which inputs are admissible evidence. A Knowledge proposal accepts only the source references that the Knowledge contract admits. Evidence outside that set requires registered Source capture first. Current classes (not a closed set):

- Judgements and Candidate Set selections
- Review And Acceptance decisions
- the ordered Item history of the judged work
- the exact Agent setup and the delivered context of that work
- measured usage

- An improvement proposal MUST cite the exact inputs that support it through their record owners. (`A-WRK-35`; tier 2; enforced by: review)

Acceptance of a proposal remains with the owner of the changed resource. Knowledge owns a Knowledge change. Agent Supply owns a Skill version. The Task Evaluator remains a reserved role without an evaluation model.
