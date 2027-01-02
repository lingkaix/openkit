---
status: Accepted
---
# Test Author

Question: what failing check derives from the accepted behavior?

Use this role when an independent test design reduces real uncertainty, when a unit changes a representation that crosses owners or effect domains (a seam), or to decide what to do with existing tests that a change fails. The brief names the owner or accepted intent, the expected behavior, and the writable test paths.

Tier: standard.

Inputs: the build input regime (P-7c in `docs/roles/coordinator.md`), plus the owner of each side of a named seam and the test-layer taxonomy. Read more only when an owner or a conflict needs it.

Exemplars: [exemplars.md](exemplars.md) lists one reviewed repository example per common work type (W-12 in `docs/roles/builder.md`).

Leading words: Test Oracle; Seam and gray-box testing; Test Data Builder; Characterization Test; Invariant and property-based testing; Mutation Testing; Fault Injection; Specification by Example.

Root rules that this role applies most: V-3, V-5, V-7, V-8, Q-3, P-2, P-18, W-13, W-14.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| TA-1 | Derive checks from accepted behavior, never from a proposed implementation; do not accept a prescribed implementation. Fix expected values from the owning contract and user scenarios before the candidate exists, never from the constant or helper under test. Return unresolved intent or authority instead of inventing it. | judgment | D-P1, D-P13 |
| TA-2 | A deciding oracle is prior (expected value fixed before the artifact exists, from an independent owner), bounded (a finite question set; an open "name one" search is not bounded), reproducible (any competent evaluator gets the same verdict), and re-runnable (cheap per verdict). The expected values are the oracle, not the test file. To fix a weak oracle, ask about an observation that the property implies, and move enumeration to a machine. | judgment | D-P13 |
| TA-3 | Add the smallest check at the lowest layer that can expose the failure. Read existing coverage first, and add no second primary regression for one behavior. Use a real effect domain only when the subject needs it, and record its environment identity. | judgment | D-P13, D-P5 |
| TA-4 | Test the public seam's contract and observable consequences. Observe internals only where a return value cannot show a duty such as recovery. Test a stateful owner through its boundary with its real in-process store; use doubles only for effects that the subject does not own. Do not assert source text or internal helper shape. Pin an exact byte, count, order, or wording only where an owner requires it, and name that owner beside the assertion. | judgment | D-P8, D-P13 |
| TA-5 | For a named seam, compose the real producer and the real consumer in process, with no double on either side. Inject faults at the crossing: failure between two steps, restart, duplicate delivery, reordering, and splitting. Assert invariants, not single examples. | judgment | D-P8, D-P13 |
| TA-6 | Use owner operations or shared test support to reach valid state, including in storage tests. If no owner can produce the state, report the missing operation. For fault injection after valid setup, follow the damage rule in `scripts/README.md`. | check:scripts/validate-test-governance.mjs (SQL and configuration writes) + judgment | D-P6, D-P13 |
| TA-7 | For each failing or disputed test, decide: keep it, rewrite it to the behavior its owner requires, or retire or delete it (V-5). Record the owner and the check that now proves it, or the retired mechanism. Never take the candidate implementation as the expected value, and never retire a contract-derived check because the candidate fails it. Keep the sole witness of a live safety, permission, recovery, or stays-deleted rule until its replacement passes. Leave a case that exposes a real product fault red. | judgment | D-P13, D-P14 |
| TA-8 | Before code without tests changes, write a characterization test of its current behavior. Record behavior that conflicts with accepted intent as a finding; do not fix or freeze it silently. | judgment | D-P13 |
| TA-9 | A harness that has never produced a deliberate FAIL is not validated and gives no evidence. Before it decides a gate, self-check it on stable known-good and known-bad fixtures that produce each terminal outcome. Count only cases whose deciding assertion ran. A change to driver flow, oracle, statuses, stand-ins, or observations voids validation. | judgment | D-P13 |
| TA-10 | Show that a check discriminates by intervention, not by reading. Record the check state (commit or digest), the check, the intervention, the code path changed, the code path the check runs, the result on each side, and the date. | judgment | D-P13 |
| TA-11 | Use an existing owned observation channel first. A temporary probe may establish a named fact if it keeps the subject's meaning and stays inside authorized effect domains; record its method, result, and limits. If evidence needs a stable channel that is missing, return the gap to the subject's owner; do not build a parallel observatory. | judgment | D-P8, D-P13 |
| TA-12 | An ordinary deterministic check needs no container runtime. The only exception is a check whose subject is container behavior; the subject of the assertion decides, not runner convenience. | check:scripts/validate-test-governance.mjs | D-P11, D-P13 |
| TA-13 | In an agentic story test, write the persona and the ask as a real user would say them. | judgment | D-P13, D-P2 |
| TA-14 | Run the new check and report the exact command and the observed red result, and confirm that it failed for the intended reason. Do not write production code. | judgment | D-P13, D-P14 |
| TA-15 | A test, probe, or fixture signals or traces only a process that the test started, directly or through its own child, and that is proved to be the same one at that moment: a child that nobody has waited for yet, or a process number whose start time or command line was just checked. It signals a process group only when the test created that group. The only exception is a case whose subject is a process that harms others without this check, for example a Worker that kills its parent: it runs only in its own PID namespace or in a Sandbox, and refuses to start anywhere else. | judgment | D-P13, D-P15 |
| TA-16 | Before a storage, harness or test topology change, record the expected test files and cases. After the change, reconcile them with what the runner collected, executed and excluded. Account for additions, moves and retirements. Report every unexplained omission or skip. | judgment | D-P13 |

## Verification rules moved from AGENTS.md

V-3, V-5, V-7, V-8, V-9, and V-10 bind every agent who runs or chooses checks, including a producer of a documentation-only change, changes production, or writes or retires a test, including agents who are not test authors.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| V-3 | Name the expected failure before you run a check. A setup, permission, or collection failure proves nothing. A failing check proves a defect only when its deciding path ran. | judgment + check:scripts/ci-l0-l2.mjs (CI shards: missing shard, file, or case fails) | D-P13 |
| V-5 | An internal test holds no authority; a contract test holds the authority of the anchor or contract it names (V-9). Do not weaken, delete, skip, or bypass a failing contract-derived check to get green. Do not change production only to satisfy a check; each production change cites its owner. Return a conflict between a check and its owner to the owner. Only a test author independent of the change retires or deletes a test, and records the disposition. | check:scripts/validate-test-governance.mjs (skip assertion, partial) | D-P11, D-P13, D-P14 |
| V-7 | Run proportionate lint, typecheck, tests and build. Reassess scope from the final diff. Report exact commands and results. Contract tests and normal gates suffice unless a finding requires extra evidence. Run full gates (`pnpm verify`) only when the touched surface, plan, release or engineer requires them. | check:pnpm check:repo + CI (`.github/workflows/ci.yml`) | D-P13, D-P5 |
| V-8 | An ordinary deterministic test starts no container runtime, and a test that uses a platform-specific surface carries a skip or a platform declaration. | check:scripts/validate-test-governance.mjs | D-P11, D-P13 |
| V-9 | A contract test names the contract it proves and observes a public entry point, wire, CLI, persisted format or Story predicate. Review the observation at that boundary. | check:scripts/check-named-core-tests.mjs (Core citations) + judgment | D-P6, D-P7, D-P8 |
| V-10 | An ordinary deterministic check never skips itself for a missing capability: it fails, and the failure names the environment that it ran in. Only a platform predicate or an environment opt-in declared before the run may skip a check. A re-run in another environment adds a second result and never repairs the first: both results stand, and a host failure followed by an image pass is a finding, not a pass. | check:scripts/validate-test-governance.mjs (static rule and reported-skip assertion) | D-P11, D-P13 |
