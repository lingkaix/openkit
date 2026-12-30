---
status: Accepted
---
# Knowledge And Personal Memory Model

This document defines OpenKit knowledge semantics.

This document owns personally owned Memory, Workspace- and Server-owned Knowledge, their common notebook semantics, sources, derived representations, proposals, reviews, Knowledge Manager responsibilities, retrieval, evidence assessment, knowledge-derived material selection and preparation, and the boundary between reusable understanding and task-time context.

This document does not own runtime session continuity, workflow progression, concrete Context Package files or delivery traces, final worker prompt assembly, vault secret storage, raw domain-system records, protocol record schemas, storage layout, UI design, or opaque agent-runtime memory.

Memory is the user-facing name for User-owned reusable understanding, preferences, learning and personal context. Knowledge is the name for reusable understanding owned by a Workspace or CoreServer. They use one governed knowledge model; Memory is not a second storage engine or a hidden Agent state.

Server Knowledge is the Server's shared knowledge base, mainly for sharing information across Workspaces on that Server. Workspace work can query both its Workspace Knowledge and Server Knowledge when the Server Knowledge owner admits the actor; User Memory does not enter shared work.

Knowledge is not runtime session state, a prompt dump, hidden agent memory, raw source storage, or a replacement for an external system of record.

## Purpose

OpenKit keeps reusable understanding in an explicitly User-, Workspace- or Server-owned notebook and makes relevant, governed material available near agent work. User Memory emphasizes personality and continuity; shared Knowledge emphasizes work and organizational understanding. Ownership, applicable context and source restrictions are independent of those presentation names.

Sources remain evidence, knowledge remains curated interpretation, and Context Packages remain bounded task-time projections rather than copies of the notebook.

## Principles

- Memory is User-owned; Knowledge is Workspace- or Server-owned. None is agent-owned.
- Authorized humans retain final authority over reviewed knowledge.
- The Knowledge Manager may inspect, retrieve and edit an explicitly delegated notebook through one validated publisher. Ordinary authorized maintenance need not create a human Review; critical-content and sensitive-effect decisions retain their owning human authority.
- Sources provide evidence; knowledge stores curated interpretation.
- Context Packages are governed task-time projections, not raw workspace dumps.
- File-system-first knowledge remains inspectable, portable, editable, and easy to back up.
- Indexes, embeddings, graph edges, summaries, and read models are rebuildable accelerators rather than durable knowledge authority.
- OpenKit preserves context near worker execution without absorbing domain systems or their source-of-truth records.

## Canonical Terms

`Knowledge Store` is the common scope-bound system that manages reusable knowledge, notebook pages, source references, content revisions, optional proposal/review decisions, retrieval indexes, and knowledge selection for Context Packages.

`Knowledge Page` is a durable, reviewable, user-visible unit of reusable knowledge.

`Knowledge Source` is evidence or material cited by a knowledge page, proposal, claim, source summary, or Context Package.

`Derived Representation` is model-readable or searchable material derived from an identified source, such as extracted text, OCR, captions, transcripts, chunks, summaries, thumbnails, or metadata.

`Knowledge Proposal` is a pending request to create, update, merge, split, supersede, archive, or delete Knowledge Store content. It has ordered versions. A version never changes: it is one exact candidate revision on one published base revision.

`Knowledge Review` is an explicit decision by an authorized human to accept, reject, or defer a Knowledge Proposal. A decision is about one whole version. Changed content is a new version, and it needs its own decision; there is no combined edit and acceptance.

`Knowledge Manager` is the internal agent role that retrieves, explains, writes, integrates and organizes Memory and Knowledge through governed Core tools. It maintains each OpenKit Knowledge Format (OKF) notebook's root `index.md` as a bounded scope overview.

`Observation` is a low-friction agent-recorded signal about work, source material, or repeated behavior; it is not active knowledge by default.

`Notebook` is the user-facing product projection over knowledge pages, source references, proposals, and review history.

`Context Package` is the task-time projection of selected knowledge and other authorized context sent to a worker agent.

## Boundaries And Non-Goals

Knowledge owns scope-bound reusable understanding and source-traceable selection. Personal Memory is the User projection of the same primitive; Skill is procedural behavior and supporting code owned by Agent Supply, not a privileged Knowledge Page. Facts and preferences do not become executable instructions merely because a model stores them.

Knowledge does not own workflow progression, worker execution, final semantic context composition, concrete Context Package persistence or delivery, raw external records, permission semantics, audit schemas, or secret material.

Artifacts may become Knowledge Sources, but artifacts are not required between ordinary source ingest and a Knowledge Proposal.

The Knowledge Manager only manages and queries its notebook scope. It has no network tools or effects outside that purpose. Claim confidence retains its numeric 0..1 meaning. A Policy-bound evidence assessor supplies evidence and never publication authority. Current authority and required human decisions still apply.

- A Claim MUST be an OKF page that the Knowledge Manager manages and queries. A separate canonical ledger of claims MUST NOT exist. (`A-KNW-1`; tier 2; enforced by: review)

Reusable observations and conflict analysis use OKF Observation pages under the same Notebook lifecycle. Operational event identity, actual decisions and Audit retain their existing owners. Solidified reusable procedures belong in Skills; all other reusable understanding belongs in the owner-scoped Knowledge Base. Governed Knowledge publication refuses competing Procedure page authority; descriptive context and exact Skill references may remain.

- Operational history, raw Sources, candidates, app records and authority configuration MUST keep their owners and MUST NOT become extra curated grounding stores. (`A-KNW-2`; tier 2; enforced by: review)

Rule, Effect and business Objective pages use governed Scope Schema types and applicability metadata for type-aware retrieval; an Objective page does not own Goal execution. An Effect states its basis and last check. Knowledge grants no authority (A-SEC-2 in [Security](security.md)); this holds also for a retrieved rule and for a confidence value. Safety-critical rules use a pinned Skill or a Policy-bound independent validator.

The Server Knowledge maintenance Thread is Server-owned and visible under current Server administration authority. Workspace membership does not admit its history. A run uses explicit Server inputs and human notebook changes. It does not learn automatically across Workspaces.

The Knowledge Manager uses existing Thread, Turn and Item owners for conversation continuity. It owns no separate runtime, scheduler, retry queue or publication authority.

## Authority And Projection

Authorized users or team members own Knowledge Review decisions and direct user-authored knowledge.

Working internal agents and Workers receive the applicable notebook overview and ask the Knowledge Manager for relevant understanding. The Knowledge Manager retrieves with tools, answers with `page@revision` and `source@digest` citations, and states uncertainty. Users provide intent, information and approval; authorized simple direct edits remain available.

The Knowledge Manager prepares answers, context material, proposals and notebook edits under current scope and source authority. One maintenance Thread serves each notebook scope as the work record and approval place, not a resident agent. Explicit requests and scheduled maintenance start fresh bounded Turns with one writer. Users inspect and approve maintenance in that Thread. Cross-run memory is the notebook and its commit history. Independent query runs remain bound to each asker's query context and audience.

The Knowledge Store validates and persists knowledge, proposals, reviews, content identity and lineage, and retrieval projections through its existing owners.

The Workflow Coordinator decides how authorized material combines with task instructions, workflow state, constraints, capabilities, stop conditions, and review policy.

The owning Task boundary persists, materializes, and delivers the resulting Context Package for a standalone Task and for a Task a Goal admitted, through the separately owned delivery trace. The Goal's Coordinator uses assembled input and reads, and does not use that package.

A Knowledge selection or preparation result, workspace record, imported record, or diagnostic trace does not prove that a worker received or used knowledge. A bounded body, excerpt, or descriptor retains its delivered digest separately from the canonical page/source digest. Indexing or media extraction does not publish Knowledge. Missing or incomplete representations cannot prove body absence. The Context Package owner proves its delivered bytes; an existing capability call records the exact Knowledge Manager answer delivered through a Worker tool.

## Artifact Derived Views

- An Artifact with an admitted document media type (such as PDF or structured office, ebook, and HTML document formats) MAY receive a bounded, derived plain-text representation in the existing Context Package representation slot, so that agents can read it through bounded byte-range views. This MUST NOT mutate or replace the canonical original. (`A-KNW-3`; tier 1; enforced by: review)

The derived representation keeps its own representation identity, digest, and byte length distinct from the canonical original digest and size, and never claims complete body absence because non-text or embedded visual content is not proved absent. PDF retains per-page text-layer locators; non-PDF document plain-text representations expose byte-range chunks without synthetic page locators. Document readers run isolated from Core authority and external resources; when a reader binary is unavailable, derivation fails closed and the Artifact stays an unavailable unsupported descriptor rather than crashing or substituting unverified bytes.

## Lifecycle

Sources and interactions supply evidence; human and Agent edits work from one fixed notebook revision; the Knowledge Store validates the complete candidate and current authority before publishing a new revision. A human Review is an additional path when required, not the mandatory intermediary for every ordinary delegated edit. Default retrieval selects valid active pages, then the existing Context Package and worker-delivery owners project and prove exact delivered content.

One published notebook revision owns the current OKF content tree and retained history. An editing workspace is temporary, and indexes, summaries and materialized directories are rebuildable projections. Multiple file changes publish as one revision, after a check that no page that they change moved on since the revision that the writer saw; a stale writer cannot overwrite a newer edit. Creation, editing, merge, split, archive and restoration use this same boundary.

- An edit, a restoration and a reversal MUST name the published revision that they start from, and MUST create a new revision on the current one. They MUST be refused when a page that they change is no longer as it was in the revision that they start from; a change of other pages is no conflict, and `A-KNW-26` says what is still checked. They MUST NOT silently overwrite a later edit, erase old evidence or the history between, or undo external effects. (`A-KNW-4`; tier 1; enforced by: `apps/nanocore/src/contract/a-notebook-edit-loses-no-other-edit.test.ts` cases "goes through beside an edit of another page that starts from the same revision", "is applied once and refused once when two edits of one page start from the same revision", "is refused when somebody else made a page of that name meanwhile", "brings one page back beside a later edit of another page, and not over a later edit of its own", "changes no page when one of its pages moved on", "removes a page beside an edit of another page", "never brings a removed page back, and never removes a page that was changed meanwhile", "starts only from a revision that was published" and "is taken back beside a later edit of another page, and not over a later edit of its own", review)

Capture, successful no-op, draft, required Review, publication, conflict and incomplete command evidence are distinct outcomes. Restart reads published content and existing evidence; it never resumes a hidden editor or infers publication from a candidate.

## Knowledge Base Files

Each scope retains a fixed default Knowledge Base ID, carried by its references. Each scope has one Knowledge Base. Notebook Git holds that Knowledge Base's OKF pages, navigation, log and admitted SourceSummary pointer pages, replacing the external Source registry. Each revision holds the scope schema that it was checked against, so the published revision alone says which pages and which schema are current, and reads validate pages against that schema. Its default local mount is physical `raw/`; each additional Storage mount reserves the logical prefix `raw/<mount>/` and resolves bytes through its declared backend root. Additional locations can remain reference-only. The Knowledge Manager maintains interpretation and chooses media recipes through a Skill, without modifying originals.

Knowledge interchange preserves canonical paths wherever possible, with each required difference stated explicitly. Backup copies canonical files unchanged; Workspace export serves external use. Missing originals retain honest metadata, not replacement bytes. Derivation supplies indexable units, retrieval owns embeddings and indexes, and content access stays NanoCore-mediated.

## Sources And Generated Learning

Sources preserve evidence identity and lineage; knowledge preserves reusable interpretation.

The same source may support multiple Knowledge Pages, and a Knowledge Page may cite multiple sources.

OKF front matter has a closed core and open extensions. Required fields retain strict validation; users and agents may add descriptive extension fields. No page-level origin or trust field is required. Each notebook commit records its change source through existing producer, authority and source references; an optional origin note is an extension.

Raw sources remain source material until an authorized notebook publication creates curated interpretation. Human-authored, human-reviewed and delegated Agent-authored content remain visibly distinguishable.

- An explicit bounded inspection of exact completed work history MAY produce a source-linked pending Knowledge Proposal. (`A-KNW-5`; tier 1; enforced by: review)

That inspection is not a Knowledge Review. It may draft a candidate or, under separately admitted notebook maintenance authority, publish an ordinary validated edit.

- Generated learning MUST keep its source lineage, and it MUST have explicit current maintenance authority or the exact decision of a human before publication. Only an authorized human can supply a required Review, and content that needs one MUST NOT be published without it. A model MUST NOT authorize or confirm its own factual claims. (`A-KNW-6`; tier 1; enforced by: `apps/nanocore/src/knowledge/knowledge-maintenance.contract.test.ts` cases "Knowledge Manager: keeps an edit as a Proposal, and a person puts exactly it into the notebook" and "Knowledge Manager: publishes on the authority that the Workspace gave, except protected and removed pages", `apps/nanocore/src/contract/only-a-person-decides-about-a-notebook.test.ts` case "takes the decision about a Proposal from its person only", review)
- Citation count, elapsed time, repeated generation, absence of rejection, schedule execution, or later agent use MUST NOT confirm or promote generated learning. (`A-KNW-7`; tier 1; enforced by: `apps/nanocore/src/contract/a-proposal-revises-as-a-new-version.test.ts` case "drafts ordered v2 via knowledge.proposal.draft with stable replay operationId and enforces A-KNW-7/8/9/10/13", review)
- Workspace-only work, imported history, reconstructed history, standalone Knowledge operations, and records without accepted proof of delivery to a Worker MUST NOT masquerade as the output of a completed Worker. Such provenance requires the exact completed Worker Turn and its owning delivery trace. (`A-KNW-8`; tier 1; enforced by: `apps/nanocore/src/contract/a-proposal-revises-as-a-new-version.test.ts` case "drafts ordered v2 via knowledge.proposal.draft with stable replay operationId and enforces A-KNW-7/8/9/10/13", review)

## Proposal Review, Application, And Reversal

Humans own maintenance delegation and required decisions. The Knowledge Store owns validation and publication. Ordinary authorized edits may publish without a synthetic Proposal/Review; a required decision is about one exact version, which fixes its base, its bytes and its source evidence. Changed bytes require a new decision, and so does a change of a page that the version changes. A change of another page does not. A model cannot change its own scope, maintenance policy or critical-content rules through notebook text.

One edit can change several files, repair links and update page states. Final validation prevents invalid active content, broken affected references, source disclosure and silent overwrites; temporary draft inconsistencies are allowed. Notebook history retains exact old/new content and responsible actor/producer history. There is no separate page-counter/full-byte archive or merge/split workflow. A content version is not proof of truth or authorization for future operations.

- Reviewed Knowledge MUST stay under human authority and MUST NOT become agent-owned. (`A-KNW-9`; tier 1; enforced by: `apps/nanocore/src/contract/a-proposal-revises-as-a-new-version.test.ts` case "drafts ordered v2 via knowledge.proposal.draft with stable replay operationId and enforces A-KNW-7/8/9/10/13", review)
- A direct change by a human MUST pass the current validation, and it MUST NOT keep the acceptance label of a reviewed Proposal across changed bytes. (`A-KNW-10`; tier 1; enforced by: `apps/nanocore/src/contract/a-proposal-revises-as-a-new-version.test.ts` case "drafts ordered v2 via knowledge.proposal.draft with stable replay operationId and enforces A-KNW-7/8/9/10/13", review)
- A required Review alone does not prove publication. The published revision, the exact content, the required Audit and the command evidence MUST agree, also when the content ref already advanced. (`A-KNW-11`; tier 1; enforced by: `apps/nanocore/src/contract/a-decision-publishes-what-was-shown.test.ts` case "is published and answered also when it changes the overview of the notebook", `apps/nanocore/src/storage/user-memory-decision.contract.test.ts` case "asks for recovery of one Proposal without the Audit of its decision, and the pages stay in use (A-STO-7, A-KNW-11)", review)
- What is published MUST be exactly the change that its author sent or that a person decided, on the current revision. Core MUST check the revision that it publishes, not only the revision that the change was made on, against the current schema, links, protection, forgotten and masked pages and Source authority. The record of the publication MUST name the decided version too when it is another revision. (`A-KNW-26`; tier 1; enforced by: `apps/nanocore/src/contract/a-notebook-edit-loses-no-other-edit.test.ts` case "is checked with what the notebook holds now", review)
- The scope schema MUST change only through the decision of a person about the schema itself. An edit, a restoration of pages, a reversal and a Proposal MUST NOT change it. An import is possible only into a notebook that nobody has used yet, and it brings the schema of the package with its pages. An import by a person is that person's decision about the schema; an Agent MUST NOT import a package whose schema is not the default one. A restoration of a Workspace is one point in time: it brings the schema of its backup back together with the pages, and its report MUST name the schema when it differs from the live one. (`A-KNW-29`; tier 1; enforced by: `apps/nanocore/src/contract/a-person-decides-about-the-schema-of-a-notebook.test.ts` case "stays as it is when pages of an earlier schema come back", `apps/nanocore/src/storage/knowledge-package-service.test.ts` case "refuses an Agent importing a package with a custom schema, allows an Agent with a semantically default schema, and allows a person with a custom schema (§8.19)", `apps/nanocore/src/storage/workspace-knowledge-restore.test.ts` case "restores captured masks and pages at capture point without merging post-backup masks", review)

[Command Idempotency](protocol.md#command-idempotency) governs the validity and the replay of receipts.

Failure before publication leaves the earlier version intact. Exact historical reads still require current scope/source permissions.

Archival excludes a retained page from ordinary retrieval. Explicit removal/forgetting retains its required human confirmation. Forgetting blocks active and normal historical retrieval and the application of stale candidates before the cleanup of derived data (A-POL-59 in [Policy](policy.md)); independently retained evidence and backup bytes remain subject to their disclosed retention. Ordinary forgetting does not promise physical erasure.

- What was forgotten MUST NOT come back automatically from the same source versions. A restoration or an import by a user MUST NOT bypass this suppression or a revoked source authority. (`A-KNW-12`; tier 1; enforced by: `apps/nanocore/src/knowledge/memory-maintenance.contract.test.ts` case "A-POL-59: what comes from something that the person forgot is not shown, not kept and not published", review)

A person can forget a page of their own Memory, and that is final. An administrator can mask a page of Workspace or Server Knowledge with a reason, and can take the mask back. Forgetting and masking are one record in the store of the owning scope, written in the transaction that removes the page from the current revision.

- Every read of a notebook, current or historical, MUST honor the current masks and forgotten pages, and a restoration of pages or an import MUST NOT bring such a page back. Git history is not rewritten: the bytes of the page stay in the notebook history, and in each backup until the retention of that backup ends. (`A-KNW-27`; tier 1; enforced by: `apps/nanocore/src/contract/memory-belongs-to-one-person.test.ts` case "is gone from every read after that person confirmed that it is forgotten, also after a crash", review)
- A restoration of a Workspace or of the whole deployment returns the captured Knowledge pages, masks and forgets of its backup together as one point in time. The restore preview and report MUST name the capture time of the backup and tell the administrator before acceptance that masks and forgets made after that backup will be lost, and when the replaced state cannot be read that later masks and forgets are unknown. (`A-KNW-28`; tier 1; enforced by: `apps/nanocore/src/contract/a-restored-workspace-keeps-its-masks.test.ts` cases "returns captured masks and reverts masks made after the backup" and "restores a page that was masked in the backup as masked even when unmasked later", review)

A mask or a forget changes no Item. A message or an answer that quotes the page stays as it was published, and everybody who may read that conversation can still read it. An Assistant that was given the page in an earlier Turn of that conversation is told in its next Turn that the page is gone.

- A person who forgets or masks a page MUST be told, before they confirm it, that conversations keep what they quoted. (`A-KNW-30`; tier 2; enforced by: `apps/nanocore/src/contract/a-hidden-page-is-gone-from-every-read.test.ts` case "hides nothing before the person saw which pages name it, and that conversations keep their quotes", `apps/nanocore/src/knowledge/delivered-context-lineage.contract.test.ts` case "traces Source revision -> notebook revision -> delivered excerpt -> export, rechecks audience on mask/restore, keeps quoted history, strips learning cursor, and reports missing trace bytes as unknown (A-KNW-30, A-PRT-20)", review)

## Automatic Learning And Evidence Assessment

Consolidation and learning from the scope's recent authorized Threads are part of Knowledge Manager maintenance. Daily scheduling has one on/off setting per Server, User and Workspace scope, default off; enable it only for acceptance, testing and evaluation. Explicit run requests remain available. Each run starts with fresh context, retains its inputs and produces candidate revisions on one published revision. Current maintenance delegation or required proposal approval governs publication; the diff is the review surface. Existing trigger and work owners retain scheduling and outcomes; no separate learning scheduler is introduced.

- Records of a Knowledge Manager run MUST NOT become later learning inputs. (`A-KNW-13`; tier 1; enforced by: `apps/nanocore/src/contract/a-proposal-revises-as-a-new-version.test.ts` case "drafts ordered v2 via knowledge.proposal.draft with stable replay operationId and enforces A-KNW-7/8/9/10/13", `apps/nanocore/src/knowledge/conversation-learning.contract.test.ts` case "learns Workspace conversations oldest-first with item citations, excludes private Threads, and preserves frontier across restart (A-KNW-12, A-KNW-13, A-KNW-20)", review)
- Human edits since the prior run MUST be inputs of the next run and MUST NOT be overwritten. A run whose changed pages moved on since its base MUST NOT publish them; it reads the current pages and makes a new version. (`A-KNW-14`; tier 1; enforced by: `apps/nanocore/src/knowledge/knowledge-maintenance.contract.test.ts` cases "Knowledge Manager: publishes on the authority that the Workspace gave, except protected and removed pages" and "Knowledge Manager: publishes beside a person editing another page, and never overwrites a page a person changed meanwhile", review)
- A failed or skipped scheduled run MUST have a visible outcome. (`A-KNW-15`; tier 1; enforced by: `apps/nanocore/src/knowledge/daily-maintenance.contract.test.ts` case "records a pause and calls no model", `apps/nanocore/src/knowledge/daily-maintenance.test.ts` case "audits a Server skip when no administrator is eligible, without listing Workspaces", review)

Usage aging and AI evidence assessment are outside this maintenance.

Users may explicitly save, inspect and edit personal Memory and eligible Knowledge, and forget personal Memory. A current task instruction overrides a remembered preference for that task without silently rewriting it. Direct user expression is distinguishable from a model inference; inferred learning follows current notebook maintenance authority and any required review. Existing source, candidate, review, page and evidence owners preserve the difference between a proposal, an assessment and an applied change.

The deferred optional AI prove is source-grounded evidence assessment of an exact claim or candidate. It records support, contradiction or insufficient evidence and its limitations; it is neither mathematical proof nor an authorization grant. An authored scope policy may require this assessment for critical generated content, but a positive result never grants maintenance authority or substitutes for a required human Review. User editing remains available without falsely preserving a verified label.

- An AI assessment MUST stay evidence. It is never permission or a human Review. A changed candidate or changed evidence MUST invalidate the assessment. (`A-KNW-16`; tier 1; enforced by: review)

Learning that yields a reusable procedure may submit a Skill candidate through Agent Supply. Skill version comparison and rollback retain that owner; factual Memory/Knowledge, procedural Skills, model-generated candidate claims and observed evaluation results remain distinguishable.

## Retrieval And Context

Retrieval selects candidate knowledge or source material; policy filtering decides what remains eligible; the owning Context Package projection records the selected bounded result.

- A Worker MUST NOT read the Knowledge Store directly and MUST NOT silently read all Knowledge. Core MUST supply selected Knowledge through a prepared Context Package or through the capability and Knowledge boundaries that Core governs. (`A-KNW-17`; tier 1; enforced by: review)
- Knowledge selection MUST keep source references, the exact content digest of each page, freshness, sensitivity, conflict state, and exclusion reasons in the governed retrieval evidence. (`A-KNW-18`; tier 2; enforced by: `apps/nanocore/src/knowledge/knowledge-retrieval.contract.test.ts` cases "A-STO-48: ranks the pages that answer a query, and names the exact bytes of each" and "Retrieval And Context: tells why a page is no fact, and nothing more about a sensitive one", review)

The owning package trace preserves only its retrieval linkage, delivered page identity and bytes, and any exclusion caused by package-stage budgeting.

The owning worker delivery trace proves the bytes and references delivered in its Context Package. For a Knowledge Manager tool answer, the existing capability call records the exact delivered answer bytes. Neither record proves that the Worker used the material.

- A claim that a Worker received selected Knowledge, and each later citation, evaluation or learning claim, MUST resolve to the applicable delivery evidence: the delivery trace of the Context Package, or the exact answer bytes in the capability call of the Knowledge Manager. A current Knowledge Page, a mutable index, a standalone selection trace or imported history MUST NOT substitute for delivered bytes. (`A-KNW-19`; tier 1; enforced by: `apps/nanocore/src/knowledge/delivered-context-lineage.contract.test.ts` case "traces Source revision -> notebook revision -> delivered excerpt -> export, rechecks audience on mask/restore, keeps quoted history, strips learning cursor, and reports missing trace bytes as unknown (A-KNW-30, A-PRT-20)", review)

## Scope And Relationships

Every Memory or Knowledge record has one explicit owner scope. Personal Memory may serve its User across authorized private work contexts. Workspace and Server Knowledge do not leak across scopes through sessions, manifests, caches, embeddings, indexes, traces or Context Packages. Current source restrictions survive capture, derivation, assessment and promotion, including when the destination is privately owned.

- User Memory, Workspace Knowledge and Server Knowledge MUST stay isolated by current owner and source authority. Personal material MUST NOT silently enter shared work or another scope. (`A-KNW-20`; tier 1; enforced by: `apps/nanocore/src/contract/memory-belongs-to-one-person.test.ts` case "is shown to that person, and to nobody else", `apps/nanocore/src/contract/private-material-stays-out-of-shared-work.test.ts` case "does not reach the agent that coordinates a shared Goal of that person", `apps/nanocore/src/contract/workspaces-are-separate.test.ts` case "does not show its Knowledge through another Workspace, not even to a person who owns both", review)
- A Workspace notebook MUST have one typed OKF page contract for the direct list, create, edit, delete and history operations of a human. A second type system for the same pages MUST NOT exist; the existing OKF type owns the meaning of a page. (`A-KNW-21`; tier 2; enforced by: review)

The Notebook owner defines public projections and one publication mechanism.

Items and work history may be Knowledge Sources, but they are not knowledge by themselves.

Artifacts may become Knowledge Sources, but they are not the ordinary ingest-to-knowledge middle step.

Vault owns secret values. That a Knowledge Page stores none is A-VLT-24 in [Vault](vault.md).

- A raw external record MUST stay owned by its external system unless it is explicitly captured as OpenKit source material. OpenKit MAY cite, summarize, and contextualize such a record without replacing the authority of its system. (`A-KNW-22`; tier 2; enforced by: review)

## Carried External Influence

- Knowledge and personal Memory written from an externally influenced agent context MUST carry its influence bit. Summaries and derived representations MUST keep it, and absent or unknown ancestry counts as influenced. (`A-KNW-23`; tier 1; enforced by: `apps/nanocore/src/storage/remote-mcp-routes.test.ts` case "marks Knowledge that an outside agent writes as influenced from outside", `apps/nanocore/src/storage/knowledge-package-service.test.ts` case "A1 + A4: imports and streams off-Main, marks imported revision externallyInfluenced=true, and inherits influence on subsequent human edits", review)
- Governed retrieval of influenced material MUST set the sticky bit of the reading agent context before use. (`A-KNW-24`; tier 1; enforced by: `apps/nanocore/src/contract/a-proposal-revises-as-a-new-version.test.ts` case "retains external influence after a Proposal is accepted (A-KNW-23, A-KNW-24, A-KNW-25)", review)
- A Review MUST NOT erase influence or grant authority. (`A-KNW-25`; tier 1; enforced by: `apps/nanocore/src/contract/a-proposal-revises-as-a-new-version.test.ts` case "retains external influence after a Proposal is accepted (A-KNW-23, A-KNW-24, A-KNW-25)", review)

[Protocol](protocol.md) and [Worker continuity](runtime-model.md) own the reading context's state; [Security](security.md) coordinates the rule.
