---
status: Accepted
id: core_seed_policy
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219, ENG-ADVISOR-AUTH-1220, SUP-POLICY-ADMIN-1220, SUP-TOOL-ABSENCE-1220
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Policy Model to Its Seed Promises

## Question

Which Policy statements pass the Core keep test, and how are they written so that they explain themselves?

## Options

1. Keep the decision record field list, the participant binding field list and the audit field list in Core. Rejected: the App API audit schema, the Policy protocol schema and Evidence own these fields; a prose copy drifts.
2. Move the named Workspace resource access rules and the Assistant disclosure acceptance predicates to the NanoCore Policy module. Rejected: no boundary contract test names these promises yet, so the module would be their only home.
3. Keep every promise, delete restatement, mechanism and field lists, and mark each checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6 and D-P7.

## Choice

Policy keeps its principles, concepts and every promise, rewritten without code names, reason codes, wire keys or lower-layer references, with 127 anchors `A-POL-1` to `A-POL-127`. The User baseline and the External Share rules stay as the engineer set them on 2026-12-18 ([External shares](20261218-external_shares.md)), although current code does not yet implement a per-User restriction or a share fact; the sprint report records both as findings.

## Premises

A-1. The App API audit schema owns the closed PermissionDecision value list and the decision record fields; the retained format register owns the stored decision families.

A-2. The Policy protocol schema owns the exact fields of a participant binding, a lifetime and a delegation.

A-3. Evidence owns audit producers, audit record content and the rule that audit records hold no secret values.

A-4. Protocol owns the pending request, who may answer it, and the Turn wait that a blocking request causes; Storage owns the removal of ordinary portable Workspace import.

## Effects

- `A-POL-119` identifies the exact current Workspace prohibition that makes an MCP Tool unreachable. Listing filters prohibitions. A direct call submits the current prohibition to the Policy Kernel (`apps/nanocore/src/worker-mcp-routes.ts:679–700,1282–1290,1323–1332,2965–2998`). Other refusals leave the Tool visible.

- `A-POL-33` uses the current Workspace configuration authority of both the deciding human and the human applying the change. The approved request and distinct confirmation express intent. Neither grants permission. `A-POL-85` refers to this one requirement. The undefined administrator condition would have suggested a new membership tier.

- The term index routes Policy Kernel and context envelope to Policy.

- Opening, Purpose, Boundary: merged into the opening owns and does-not-own statements and the Principles; Purpose deleted as motivation; the Boundary sentence on who may answer an approval and on the waiting Turn deleted as a restatement of Protocol Pending Request Semantics and Turn Semantics; the approval-override rule moved to Approval Gates (`A-POL-99`).
- Principles: the human eligibility sentence deleted (Protocol Pending Request Semantics and Administrator Eligibility state it); "this design activates none" moved into the agent approver anchor (`A-POL-88`); the NGAC principle merged with Concepts (`A-POL-1`, `A-POL-2`); the deny-by-default principle moved to the membership baseline (`A-POL-23`); the UI summary sentence from Boundary added.
- Concepts and Action: the concept list kept as prose; the model-neutral vocabulary sentence merged into the stable-vocabulary principle; the Action section folded into Concepts with its examples deleted; the NGAC invariant merged into `A-POL-1` and `A-POL-2`.
- Subject: rewritten as `A-POL-3` to `A-POL-11`; the NGAC user-element sentence moved to Concepts.
- Resource, Context: examples kept as one sentence; envelope rules rewritten without Kernel attribute values as `A-POL-12` to `A-POL-15`.
- Decision: the typical record area list deleted (App API audit schema and retained format register); the value list, precedence and combination rules kept as `A-POL-16` to `A-POL-22`; the decision field invariant merged into `A-POL-21`.
- Initial Workspace Membership Baseline: renamed Workspace Membership Baseline (the word "Initial" was a staging label); export rules from this section and from Personal Conversation merged into `A-POL-25`; the ownership sentence replaced by a link to Identity Workspace Membership, which states it as an anchor; the invitation and Token-scope invariant merged into `A-POL-26`; the role-engine invariant merged into `A-POL-29` with its adapter detail deleted as mechanism; anchors `A-POL-23` to `A-POL-29`.
- Named Workspace Resource Access: rewritten as `A-POL-30` to `A-POL-35`; storage of statements in Thread containers and "no new evaluator, role engine, ledger or workflow" deleted as mechanism and history; the current configuration authority check replaces the undefined administrator condition.
- User Baseline And Restricted Users, External Shares, Share Links: kept and rewritten as `A-POL-36` to `A-POL-51`; the share invariant merged into `A-POL-43`. The openings identify the intended restrictions and sharing model. The active User branch binds rights by credential (`apps/nanocore/src/policy/workspace-access.ts:1032–1048`). The ordinary Workspace path still requires membership and binding or administrator authority (`apps/nanocore/src/auth/operation-authorizer.ts:425–431`).
- Personal Conversation And Scoped Learning: rewritten as `A-POL-52` to `A-POL-59`; "User Memory" written as Personal Memory, the term-index name.
- Technical Administration: rewritten as `A-POL-60` to `A-POL-67`; "Ordinary Assistant and Operator administration" written as administration through the Core Assistant or an operator surface, because Core defines no Operator role.
- Shared Sandbox Resource Eligibility: rewritten as `A-POL-68` to `A-POL-73`; "route tokens" written as route credentials.
- Administrator Eligibility: rewritten as `A-POL-74` to `A-POL-80`; "This eligibility rule stays" dropped as emphasis; "Ordinary portable Workspace import is removed" deleted as a restatement of Storage Principles; the administrator invariant deleted as a repeat of this section.
- Policy Statements And Administration: the participant binding field list deleted (Policy protocol schema); operation names and reason codes rewritten as plain words; anchors `A-POL-81` to `A-POL-90`.
- Delegated Goal Domain And Statement Lifetime: "container anchor" rewritten as the bounding container, because "anchor" names a Core promise; the containment deadline routed to Security; anchors `A-POL-91` to `A-POL-98`.
- Approval Gates: the effect class table rewritten as one anchor per class with the conformance paragraph merged into them; anchors `A-POL-99` to `A-POL-107`; the approval-record invariant merged into `A-POL-99`.
- Assistant Disclosure Authorization and its subsections: rewritten as `A-POL-108` to `A-POL-124`; Acceptance Predicates merged into the matching anchors (`A-POL-114`, `A-POL-116`, `A-POL-118`, `A-POL-120`, `A-POL-122`); the read-scope invariant merged into `A-POL-108`; the reauthorization invariant deleted as a repeat of `A-POL-115` to `A-POL-118`.
- Audit: deleted as a restatement of Evidence Audit Producers, AuditEvent and Audit Data Safety.
- Invariants: kept the collapse, UI source of truth and fail-closed rules as `A-POL-125` to `A-POL-127`; the audit invariant deleted (Evidence).

## Reasoning

Every deleted line is a field list that a schema owns, motivation, history, mechanism, or a repeat of a promise that stays in this file or at its owner. Each kept promise now reads without code, and its anchor lets a contract test name it. Named resource access and the disclosure acceptance predicates stay in Core because no contract test names them. The two contradictions with code stay as written: the engineer set the User baseline and the External Share rules after review, so the code is the side that changes.
