---
status: Accepted
id: core_ready_in_diagnostics
date: "2027-01-02"
level: L2
decider: C-BUILD-OPUS as core owner, by delegation of SUPERVISOR, with the architecture review of C-LEAD-GPT-2
ruling: "SUPERVISOR, 2027-01-02, unit truth-story-diagnostics-rc10"
discussion: "Two Stories about diagnostics cited no Core statement that decides their result, 2027-01-02"
---

# Diagnostics shows Core as ready only when nothing in Core blocks work

## Question

What does a person learn when diagnostics shows Core as ready, and does that include the execution Host?

## Options

- State nothing in Core, and leave the meaning of ready to each Story and each client.
- State it for the whole deployment, with the Host in it.
- State it for Core only, and keep the readiness of a Host as an observation of its own.

## Criteria

Engineering Doctrine D-P8 and D-P15, with A-FLT-68 and A-FLT-97. A person must be able to act on the cause that is shown, and one owner must decide each fact.

## Choice

The last option, as A-FLT-99.

## Premises

Core uses the latest reports of its own parts. What it knows of a Host is the last report of that Host, so it has its own time and can be old. One word for both would hide which of them is known.

## Effects

`docs/core/fault-tolerance.md` has the new statement A-FLT-99. The behaviour does not change: Core already decides its readiness this way. The two Stories can cite the statement.

## Reasoning

A deployment without a connected Host can still serve people, so a missing Host is not a reason to call Core unready. A deployment-wide word would also be wrong as soon as the report of a Host is old.
