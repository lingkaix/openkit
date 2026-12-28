# Stories

A story describes one thing that a real user wants from OpenKit and what must be true afterwards. An agent that knows only what that user would know carries it out against a running deployment. This is the acceptance layer L6; [Testing And Verification](../../docs/cookbooks/testing-and-verification.md) places it among the other layers, and [the persistent acceptance cookbook](../../docs/cookbooks/persistent-live-acceptance.md) has the commands and the deployments.

A story proves promises that others made; it creates no product requirement. A story document is not test code.

## Which Proofs Belong Here

Add or keep a story only when it stands for one material user intent, when at least one important failure can appear only in realistic use across the public interfaces, and when no lower layer gives the same confidence for less. Then apply this test to the story's own outcome predicates, again at every change:

> A competent actor that knows only the persona and the ask can satisfy every outcome predicate.

Bounds and prohibitions pass this test (`only X`, `no Y`, `at most N`, `not before Z`), and so do facts about product records and their order. An exact sequence of calls, an exact number of calls, a fixed order of calls or a rule against retrying does not pass: the actor could keep it only when somebody told it the path. Such a proof is mechanical. Write it as a NanoCore or browser test and leave no story document.

Only the engineer adds, replaces, deletes, merges or demotes a story. An agent proposes one.

## The Document

A story is one Markdown document in one of two shapes. A directory holds only the fixtures and sample data of its one story, never a program.

```
tests/stories/<name>.story.md
tests/stories/<name>/<file>.story.md
```

The front matter is a closed set of fields that `scripts/lib/doc-fields.mjs` owns; copy it from an existing story. The `id` is the name of the document or of its directory. `anchors` is the only place where a story names what it proves:

| Entry | Meaning |
| --- | --- |
| `A-PRT-58` | One exact promise in a [Core document](../../docs/core/README.md) |
| `C-W4` | One exact member of `docs/core/lifecycle-contract.json` |
| `unresolved:docs/core/knowledge.md` | The Core document has no exact promise for this yet. It is counted as a gap. |

Cite the few promises that the outcome predicates decide. An ID that does not exist fails the check. When a cited promise changes, the reviewer of that change also reviews the story.

`docs/core/story-acceptance.json` owns the list of body sections. What goes into them:

- **Intent**: one persona and one ask, in the words of a real user.
- **Starting World**: what exists before the actor starts.
- **Outcome Predicates**: what must be true at the end, never how to get there. Each one names what decides it.
- **Perturbations**: conditions that the user does not cause, such as a restart, an update or a provider failure. An approval is not one. Write `None.` when there is none.
- **Integrity Invariants**: the names of the general checks that the story relies on, or `None.`
- **Failure Triage Notes**: how a failure is told apart from a problem of the environment or of a tool, and the lower layer that would catch it.
- When needed: **Setup**, **Required Opt-in Environment Variables**, **Evidence To Collect** and **Cleanup**.

A story contains no code block: a command in the text is the sign that the actor is being told the path. Mark a story that needs a real provider or a real Codex runtime in the front matter.

### Predicates

Each predicate states its channel and its tier.

- **Outside-in** is what the actor got back from a public surface. **Inside-out** is a named product record, for example a Turn or a pending request, read through a public operation. A log, a trace or the memory of a process is never the deciding source.
- **Required** means that the judge must see it; without that the story is `inconclusive`. A predicate may be required only when an ask that does not name the mechanism can lead to it. Otherwise it is **optional**: when it does not occur, the judge records that and the story can still pass.

## A Run

Three roles are separate agents or persons. Neither the actor nor the judge gets the development conversation, the expected answers or the reasoning of another role.

| Role | Knows | Does |
| --- | --- | --- |
| Stage manager | The whole story | Prepares the world, starts the actor, applies the perturbation, collects the evidence, cleans up. It decides only `skipped`, `environment_failure` and `tool_failure`. |
| Actor | The persona and the ask, word for word | Reaches the goal in its own way through any public surface. It has no access to the host, the database, the files of the server or the source code. An outcome that it reached through such access does not pass. |
| Judge | The story and the evidence | Decides each predicate and the result. It recomputes at least one claimed value from a public read. It never talks to the actor, does not watch a run in progress and does not read the host. For a story about safety or authority it should be another model family than the actor. |

| Result | Meaning |
| --- | --- |
| `passed` | The evidence shows every required predicate, every optional predicate that occurred and every invariant, and nothing contradicts the intent. |
| `failed` | The evidence shows that a required predicate or an invariant does not hold, or that the product blocked the supported way to the goal. Lost state, a protected effect that ran twice and exposed protected data are always `failed`. |
| `inconclusive` | The evidence cannot decide a required predicate, or the run ended after an effect whose outcome nobody can prove. This is a defect of the story: collect better evidence, or change the ask or the predicate. |
| `skipped` | The run did not start, because a declared prerequisite or opt-in is missing. A skipped story has not passed. |
| `environment_failure` | The deployment or a service that the story does not test stopped the run before the actor could finish. |
| `tool_failure` | The tools of the run itself failed before the actor could finish. |

Once the actor has finished the ask and the evidence is collected, `environment_failure` and `tool_failure` are no longer possible; a doubtful outcome is then `inconclusive`. An opinion about quality never decides a result alone. Write down where the actor needed a workaround or got lost, and give each such note an owner or a reason to drop it; it does not block the result.

A new or materially changed story counts as acceptance evidence after three runs in a row with the same result, or two for a story with a real provider or a real Codex runtime. When a story needs several runs, one verifier that is neither a judge of a single run nor the stage manager puts them together.

Keep the exact prompt of the actor, the story and its revision, the kind of environment, the times, the result of each predicate, the public reads that decided it, and the check that no secret is in the evidence. Use fake markers in place of secrets, and keep no credential or private account data. Keep the evidence of a failed or inconclusive run for one release cycle.

There is no runner, adapter or command for a single story, and a story adds nothing to `package.json` or CI. Support that several stories share uses the public clients and never changes private product state while the actor works. When a run finds a repeatable defect, a test at the lowest layer that can catch it comes with the fix.

## Check

```bash
node scripts/validate-story-schema.mjs
node scripts/generate-truth-index.mjs
```

The first command checks every story and is part of `pnpm check:repo`. The second rebuilds `docs/core/truth-index.json` after a change of front matter.

## Current Stories

| Story | What the user wants |
| --- | --- |
| `first-install-from-release-assets` | Install a published release in an empty place and see that it is ready |
| `persistent-deployment-prerelease-update` | Bring a deployment with real work to a published release and keep the work readable |
| `provider-credential-subscription-reply` | Connect one provider and get one reply without seeing the credential |
| `issue-and-revoke-workspace-access` | Give an outside helper access to one Workspace and take it back |
| `external-agent-grounded-record` | Let an outside agent explain a recorded result |
| `goal-board-to-accepted-result` | Keep two lines of work moving and accept the reviewed result |
| `issue-to-reviewed-merge` | Fix an issue and merge the reviewed pull request |
| `capture-knowledge-and-cite-it` | Save a source and get an answer that cites it |
| `review-diagnostics-and-health` | See whether a deployment is healthy, without a secret on the screen |
| `accounted-outcome-during-restart-or-update` | Learn whether work was done although the server restarted |
| `archive-delete-and-restore-workspace` | Put a Workspace aside, restore a saved copy, and delete it |
| `recover-interrupted-turn-at-capacity-one` | Keep queued requests when the running work is interrupted |
| `supply-a-workspace-repository` | Give a Workspace a public repository and let a Worker read it |

A story that says "pending" in its Starting World is not acceptance evidence yet.
