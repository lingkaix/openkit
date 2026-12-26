---
status: Accepted
id: channels_are_clients_of_core
date: "2026-12-26"
level: L2
decider: Engineer for the Channel boundary, permissions and format guarantees; supervisor for retirement of old bindings and receipts and the Workspace refusal rule
ruling: "Channel design, tenth version, section 10, answers 1–12 of 2026-12-25; ENG-SIGNOFF-VAULT-CHANNEL-1225, C1 and C2; SUP-CHANNEL-REFUSE-ASYM-1225"
discussion: "Channel design of 2026-12-25, sections 4, 5, 8, 10 and 12; final review of the tenth version"
supersedes: "core_database_service_tables for Channel records only; the Channel storage and pairing choices of 20261120-control_kernel_and_service_storage, not the other storage owners"
---
# Channels are clients of Core

## Question

How can a User connect an outside conversation or receive notices without giving a connection program the User's authority or making each platform part of the Core data format?

## Options

- Retain the Discord tables, pairing credential and approval proofs in Core. Rejected. Another platform would change the stored model and its checks.
- Give a program an ordinary User Token. Rejected. It could reach other Threads or speak for the person outside the confirmed conversation.
- Bind a separate integration Token to one Channel and put the platform and delivery work in one extension. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6, D-P8 and D-P15: keep retained data usable, keep each decision with one owner and limit authority at the boundary.

## Choice

The Channel owner confirms the outside place and chooses the inside end. Core admits the integration through a restricted port. The extension keeps the evidence needed to recognize a repeat across a change of ends. Core still owns the work, the outstanding requests, the security notices and the decisions. An inbox points to the App instead of making decisions in the conversation.

## Premises

1. The operator of a connection can read its messages and can supply text. Confirmation of a place does not prove that the User wrote the text.
2. A Workspace restore can roll back command receipts. A deployment restore can bring back a revoked Token. Neither proves present authority or absence of a previous effect.
3. The pre-freeze cut retires Discord links, outstanding codes, disclosures, send history and inbound receipts, not requests, decisions, answers or Audit. The old readers still describe the installation until that cut. A person opens a new Channel and can get a second notice for a still-open request.
4. Permanent receipts prevent a repeat without an age limit. A message written before the present binding or during a pause still cannot start work.
5. The default Policy gives every member permission to configure the Workspace, preserving answer 10. A restriction on configuration still applies when enabling Channels again, but never blocks a refusal.
6. The v0.2.0 HTTP promise depends on an independent program working in both directions from the reference page alone. Without that proof the release omits the interface.

## Effects

- `docs/core/core-concepts.md`, Channel and the relationship diagram; `docs/core/architecture.md`, App And Channel; `docs/core/work-model.md`, entry terminology including A-WRK-11 to A-WRK-13 and A-WRK-15. Remote MCP and the administrator CLI are entries.
- `docs/core/communication.md`, Common Channel Contract and Notification Boundary, A-COM-6 to A-COM-10, A-COM-18 and A-COM-39 to A-COM-42: confirmation, audience, Workspace refusal, message identity, attribution, link fallback, per-recipient acknowledgement or authorized closure before a security stop completes, send claims and the exclusion of direct decisions.
- `docs/core/communication.md`, A-COM-43: the public HTTP contract covers the address, authentication header, four methods, field names, results, limits, errors, start, end, repeat and takeover. The 30-second response bound remains public. The 25-second wait, 90-second activity threshold, retry delays of 1, 5 and 30 minutes and five-minute timing windows are not frozen.
- `docs/core/identity.md`, ActorRef, A-IDN-7, A-IDN-12, A-IDN-13 and A-IDN-32: management, revocation and the binding to both ends. A-IDN-10 still excludes a Token for an external participant.
- `docs/core/evidence.md`, the credential reference and Audit of Channel Token issue and revocation, including the owner's administrator status at that change; `docs/core/protocol.md`, A-PRT-46: input from the integration is external even on a personal connection.
- `docs/core/storage.md`, Server Storage Owners, A-STO-123 and A-STO-124: the extension owns the two retained files, not the source of attention. Deployment backups exclude the files. Restores preserve Workspace refusals and distinguish missing settings from a Workspace present only in the backup.
- `docs/core/retained-format-register.json`, Channel connections and bindings, Channel sessions, inbound receipts and send outcomes including the current session's last reported number and outcome comparison, the binding in Core identity, authentication and membership, the refusal under Workspace metadata and the limits of the two outgoing Discord and notification families. This records reader obligations, not a migration or a claim of release-pair coverage.

## Reasoning

Message identity belongs to the connection, not to the current destination. Binding the Token to the exact ends prevents a moved conversation from inheriting old authority. Keeping the replay evidence outside a Workspace prevents a restore from starting work twice. Excluding connection state from deployment backups prevents a backup from reviving a closed route.
