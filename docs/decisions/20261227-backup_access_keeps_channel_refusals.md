---
status: Accepted
id: backup_access_keeps_channel_refusals
date: "2026-12-27"
level: L2
decider: engineer
ruling: "ENG-RESTORE-REFUSAL-SCOPE-1227"
discussion: "sprint-connect, refusal of Channels at a restore"
supersedes: "The sentence of A-STO-124 on operator authorization from channels_are_clients_of_core, only"
---
# Accepting backup access keeps each readable refusal of Channels

## Question

An operator restores a deployment and accepts the backup for state that cannot be read. For which Workspaces does the backup then decide about Channels?

## Options

- For all Workspaces, as A-STO-124 said. Rejected. One damaged file would open Channels in every other Workspace whose refusal is plain to read.
- Only for the Workspaces whose present refusal cannot be read. Chosen.

## Criteria

Engineering Doctrine D-P15 and RT-1.

## Choice

The ruling: "If the operator explicitly authorizes use of backup access for state that cannot be read, the backup setting applies ONLY to the Workspaces whose present refusal cannot be read for that reason; a readable refusal always stays."

## Premises

1. The operator names what cannot be read, one owner at a time. An acceptance says nothing about what can be read.
2. The settings file holds the refusal and the Workspace Policy. The Policy can be invalid while the refusal beside it is readable.
3. A request to refuse that was never stored in the settings is known only from the database of the Workspace.

## Effects

- `docs/core/storage.md`, Server Storage Owners, A-STO-124: the sentence on operator authorization, the duty to keep a readable refusal, and the cases that enforce the clause.

## Reasoning

A person who may configure a Workspace can allow Channels again at any time. A Channel that opened by mistake may already have sent something. So the narrow reading costs one action, and the wide one can cost a disclosure.
