---
status: Accepted
---
# Engineering Glossary

This glossary is the Ubiquitous Language of the engineering process: the words that root AGENTS.md, the governance documents, the role contracts, and change records use for how this repository is built. Product words such as Workspace, Thread, Turn, and Coordinator belong to a different bounded context, owned by docs/core/core-concepts.md. The decision and its reason are recorded in [a decision record](legacy:docs/decisions/20260923-engineering_vocabulary_and_writer.md).

## Scope

Root `AGENTS.md` T-5 makes this glossary the vocabulary of the engineering process. It defines:

- The meaning, within the engineering-process context, of every term listed below, and the fixed phrase for each meaning of an overloaded word.
- Which project-specific terms remain, which were renamed, and which words are avoided.
- The resolution of words that collide with the product context.

A rule that uses a term stays in the document that owns the rule; an entry here defines the word and points to that owner without restating the rule.

### Classic Terms

These terms keep their standard meaning. The source names where the meaning comes from; the usage notes say where this project narrows it and which role contracts name it as a leading word.

| Term | Source | Project usage |
| --- | --- | --- |
| Abstraction barrier | Abelson and Sussman, SICP, section 2.1 | Callers use data only through its constructors and selectors; used to ask which values are bound once and passed on opaquely. Reviewer. |
| Ablation | Machine-learning ablation studies | Removing one mechanism to learn which required behavior it carries. Decided only with a check shown to see that responsibility. Builder, reviewer, auditor. |
| Additivity, data-directed design | SICP, section 2.4 | Adding a member by registering one entry instead of editing every operation. Consultant. |
| Chesterton's Fence | G. K. Chesterton, The Thing | Learn why a rule exists before removing it; decision records hold the answer. Consultant, writer. |
| Characterization test | Michael Feathers, Working Effectively with Legacy Code | A test that pins current behavior before a change to untested code. Test author. |
| Closure property | SICP, section 2.2 | Combining things yields the same kind of thing, so a new concept can often be an instance of an existing kind. Consultant. Not the same as all usages below. |
| Code Smell | Martin Fowler, Refactoring | A diagnostic clue, not a defect by itself; name the concrete cost first. Root AGENTS.md, reviewer. |
| Composition over inheritance | Gamma et al., Design Patterns | Reuse by composing functions and objects rather than extending classes. Builder. |
| Conway's Law | Melvin Conway, 1968 | Structure follows the communication structure that produced it; here, code grows along the lines the primary dispatches work. Primary. |
| Deep module, information hiding | John Ousterhout, A Philosophy of Software Design; David Parnas, 1972 | A small interface that hides decisions callers would otherwise reconstruct. Judged by fewer internal concepts, call orders, and compensation steps that callers must know. Primary, builder. |
| Design by contract | Bertrand Meyer | Preconditions, postconditions, and invariants as the form of a boundary specification. Writer. |
| Diátaxis | Daniele Procida | Tutorial, how-to, reference, and explanation as distinct document purposes; here normative owners, rationale, and manuals stay separate. Writer. |
| Essential and accidental complexity | Fred Brooks, No Silver Bullet | Essential complexity is the price of a requirement the engineer chose; accidental complexity is the rest. Consultant, auditor. |
| Fail fast | Jim Shore, 2004 | Detect a violated invariant at the boundary and stop with a clear error instead of continuing. Not the same as retrying fast. Builder. |
| Fault injection | Reliability engineering | Deliberately causing a failure at a boundary, such as a failed step, restart, duplicate, reorder, or split. Test author. |
| Goodhart's Law | Charles Goodhart | A measure that becomes a target stops measuring; signals never become builder targets. Reviewer, auditor. |
| Gray-box testing | Testing practice | Test the public seam's contract and observable consequences, observing internals only where a return value cannot prove a responsibility. Test author. |
| Mutation testing | DeMillo, Lipton, and Sayward, 1978 | Planting a fault to learn whether checks detect it; specification mutation applies the idea to documents. Test author. |
| Normalization | Relational database design | Each fact is stored once; a restated copy is an update anomaly. Writer. |
| Open-closed principle | Bertrand Meyer; part of SOLID | Open to extension, closed to modification, applied only at a variation point that already has a second member. Consultant. |
| Property-based testing, invariant | QuickCheck; testing practice | Assert what must always hold across generated or composed inputs rather than one example. Test author. |
| Seam | Michael Feathers, Working Effectively with Legacy Code | A place where behavior crosses between owners and can be observed or altered; the primary names one when a representation crosses different owners. Primary, test author. |
| Separation of concerns | Edsger Dijkstra, 1974 | Different responsibilities live in different places; the same idea as high cohesion and low coupling in root AGENTS.md. Primary. |
| Single source of truth | Data management practice | One owner holds each fact; other documents link to it. Writer. |
| Specification by example, example mapping | Gojko Adzic; Matt Wynne | Rules illustrated with examples agreed before building, with open questions recorded; no Gherkin runner. Test author. |
| Strategic programming | Ousterhout, A Philosophy of Software Design | Continuous design investment as part of delivery; the doctrine keeps the 10–20% heuristic and says it is not a quota. Primary, builder. |
| Test oracle | Testing theory | What an observation should have been, compared with the observation; docs/roles/test-author.md owns its classification. Test author. |
| Tolerant reader | Martin Fowler | A reader that ignores what it does not need; here only for safely ignorable fields, never for required or authority-bearing ones. Consultant. |
| Tracer bullet | Hunt and Thomas, The Pragmatic Programmer | A thin end-to-end path built first to learn the route; a Draft specification plays this role before promotion. Primary. |
| Traceability | Requirements engineering | Links from each criterion to the tests that prove it and back. Writer. |
| Ubiquitous Language, bounded context | Eric Evans, Domain-Driven Design | One meaning per word inside a context, with explicit translation between contexts; this glossary applies it. Builder. |
| YAGNI | Extreme Programming | Build nothing for a variant that does not exist yet. Root AGENTS.md, consultant. |

### Project-Specific Terms

These terms have no classic equivalent that says the same thing. Each is marked project-specific.

| Term | Definition | Scope | Owner |
| --- | --- | --- | --- |
| Safety baseline | The eight strict concerns listed in root AGENTS.md that stay strict for every task. | All work | Root AGENTS.md |
| Validated test harness | An executable test harness used as an oracle only after it has produced each of its declared outcomes. | Verification | docs/roles/test-author.md |
| Consultation outcomes: Continue, Reframe, Ask Human, Close | The four possible outcomes of a consultation. The consultant advises and the primary decides. | Process | docs/roles/consultant.md (CN-6) |
| Model tier: frontier, standard, fast | Abstract model capability used by role contracts instead of model names. | Agent coordination | docs/roles/README.md |
| All usages | The complete set of places that use a symbol, file, or record, found by impact analysis before it is changed or removed. | Change and review | docs/roles/auditor.md, legacy:docs/specs/20260719-verification_calibration.md |
| Clean-room rebuild | The documentation criterion that a fresh-context agent can rebuild a conforming subsystem from accepted prose and admitted contract artifacts without implementation source; a clean-room rebuild samples it. | Documentation | legacy:docs/specs/20260719-verification_calibration.md |
| Seed | The product vision, the engineering doctrine and the Core documents together: the intent from which agents derive, build, repair and grow the product. | Documentation | docs/core/README.md |
| Keep test | The three conditions that a statement must meet to stay in Core. | Documentation | docs/core/README.md |
| Decision record | One file under docs/decisions/ recording a durable decision and its reason. | Documentation | Root AGENTS.md (P-13) |
| Storage access lease | A Layer-2 access that ends at its required `expiresAt` or on revocation. The Host heartbeat `lease_ttl` is the same time-expiring sense. | Storage and Host liveness | docs/core/storage.md |
| Perturbation | A story condition the stage manager applies. The user does not cause it. It is never an actor step. | L6 stories | tests/stories/README.md, docs/core/story-acceptance.json |

### Overloaded Words

Use the fixed phrase for the meaning you intend. A bare word is acceptable only when the surrounding sentence leaves one reading.

| Word | Meaning | Fixed phrase |
| --- | --- | --- |
| owner | The document that decides a concern | owning document |
| owner | The single agent allowed to write a path at a time | path writer |
| owner | The component that owns an external effect | effect owner |
| owner | The existing code module responsible for a behavior | owning module |
| owner | A child record's pointer to its parent | owner reference |
| owner | The party that holds a claim | holder |
| authority | A document's power to decide | governing authority |
| authority | Permission to perform an effect | authorization |
| authority-bearing | Effect- or permission-carrying, closed-core and fail-closed. Never a bearer credential. | authority-bearing |
| projection | A derived, non-authoritative restatement of an owner | document projection |
| projection | A product read model derived from durable records | read projection (product context) |
| closure | Every use of a symbol or record | all usages |
| closure | Every record a portable export must carry | reference closure (product context) |
| closure | Combination yielding the same kind of thing | closure property |
| gate | A reserved engineer decision | engineer gate |
| gate | A check whose result decides acceptance | deciding check |
| bounded | An oracle that asks a finite set of questions | bounded oracle |
| bounded | Limited in scope | bounded (scope sense) |

### Collisions With The Product Context

| Word | Engineering context | Product context | Resolution |
| --- | --- | --- | --- |
| coordinator | The engineering role that runs project work state | The product Coordinator | Say "coordinator role" when the product Coordinator could be meant |
| work state | The coordinator's tracked list of units and findings | Product work state in docs/core/doctrine.md and docs/core/work-model.md | The product term wins. Say "coordinator work state" for the engineering list |
| Orchestrator | Not used | Not used here. The product role is the Coordinator in docs/core/core-concepts.md. | Do not say the product Orchestrator. Use Coordinator for that role. |
| audit record | A dated observation record under docs/audits/ | A product audit record owned by docs/core/evidence.md | Say "repository audit record" when the product one could be meant |
| projection | Document projection | Read projection | Use the fixed phrases above |

### Retired Terms

A retired term does not return (AGENTS.md T-5). `scripts/validate-agent-session-terminology.mjs` reads this table. A Match or Except cell is `/pattern/flags` (a bare pattern uses `iu`); write a pipe inside it as `\|`. An Except pattern that matches the path or the line skips that line. A `prose` row matches Markdown prose and source comments; a `raw` row matches every line. Only `block` rows fail the check. Decision records, release notes, external snapshots, and generated indexes are not scanned.

| Retired term | Match | Scope | Use instead | Mode | Except |
| --- | --- | --- | --- | --- | --- |
| Safety Kernel | `/\bsafety kernel\b/iu` | prose | safety baseline | block | — |
| Intent Epoch | `/\bintent epoch\b/iu` | prose | the decision record or issue | block | — |
| copilot | `/\bcopilot\b/iu` | prose | delegate | block | — |
| capability tier | `/\bcapability tiers?\b/iu` | prose | model tier | block | — |
| consumer closure | `/\bconsumer closures?\b/iu` | prose | all usages | block | — |
| Material work | `/\bmaterial work\b/iu` | prose | consequential work | block | — |
| Harness Admission | `/\bHarness Admission\b/u` | prose | validated test harness | block | — |
| lane-hours | `/\blane-hours?\b/iu` | prose | agent-hours | block | — |
| done line | `/\bdone lines?\b/iu` | prose | definition of done | block | — |
| Agent-Near Context | `/\bagent-near context\b/iu` | prose | Context Package | block | — |
| transport projection | `/\btransport projections?\b/iu` | prose | transport binding | block | — |
| terminal-affiliated | `/\b(?:terminal-affiliated\|canonical exact-owner terminal)\b/iu` | prose | candidate completion event or matching terminal Turn event | block | — |
| rebuild probe | `/\brebuild (?:probe\|question)\b/iu` | prose | clean-room rebuild | block | — |
| two handles | `/\btwo handles\b/iu` | prose | intent documents | block | — |
| intent handles | `/\bintent handles?\b/iu` | prose | intent documents | block | — |
| engineering handle | `/\bengineering handle\b/iu` | prose | engineering intent document | block | — |
| product truth | `/\bproduct truth\b/iu` | prose | source of truth | report | — |
| structured truth | `/\bstructured truth\b/iu` | prose | structured contract | report | — |
| Danger Window | `/\bdanger window\b/iu` | prose | in-doubt window | report | — |
| substrate | `/\bsubstrates?\b/iu` | prose | execution platform or communication layer | report | — |
| custody | `custod` | raw | claim, finalizer, owner, handoff, credential exposure, exposure end, revoke, process reap, rollback copy | report | — |
| turnover | `/(?<!board )turnover/iu` | raw | handoff | report | — |
| lease (proof-released or attempt sense) | `/((?<![A-Za-z])[Ll]ease\|[a-z]Lease)/u` | raw | attempt, claim, grant, permit | report | `/^packages\/storage\/\|^apps\/nanocore\/src\/knowledge\/\|^docs\/core\/storage\.md$\|lease_ttl\|scheduler_session_leases\|storage-lease\|leases under Policy\|Policy access leases\|Storage access remains/u` |

### Avoid

| Word | Reason | Use instead |
| --- | --- | --- |
| ledger | Discussion slang with no defined meaning here | round record, change record, or the specific file |
| G1, G2, D1, D2, D3, O1 when the same document does not define them | Pilot or local codes with no definition in that document | the question itself, such as caller burden |
| advisor | Not a role; folded into the Consultant | Consultant with a capability stance |
| verifier as a role | Removed role | reviewer or auditor |

## Does Not Own

- Product vocabulary: docs/core/core-concepts.md and the Core documents own it.
- Any rule, threshold, or procedure: the linked owner of each entry owns it.
- Writing rules: root AGENTS.md section T owns them.

## Related Documents

- docs/core/core-concepts.md
- AGENTS.md (section T)
- docs/roles/README.md
