---
status: Accepted
id: turn_state_column
date: "2026-12-12"
level: L2
decider: SUPERVISOR
ruling: "rr-fmt-state-literals (10d151c9-e132-4707-a3bf-f9d4425e3066)"
discussion: "Format architecture section 4.8 and state census group A"
supersedes: none
---
# Store Turn State in One Column

## Question

Which state decides a Turn transition and excludes competing work?

## Options

- A public status loses the distinction between Running, Waiting and Cancelling.
- A second state in metadata can disagree with the indexed column.
- Use the frozen state directly in the column, transition guards and indexes. Chosen.

## Criteria

History must decide T1 through T13 against one durable state. Workspace and Server work both admit one active Turn per Thread. Server work has no AgentSession.

## Choice

Both baselines constrain control_turns.status to Queued, Running, Waiting, Cancelling, Completed, Failed and Cancelled. The first four occupy the Thread and any assigned Workspace launch. The column agent_session_id owns that assignment. Retained metadata declares the cancellation evidence and terminal reason.

## Premises

The terminal reason distinguishes interruption from ordinary cancellation. The public Turn and the Core journal use the same four terminal words.

## Effects

The Turn reader projects a public status and launch reference from the columns. A terminal event retains its original public snapshot. The original transition key and revision still decide replay.

## Reasoning

A metadata update can preserve a Waiting or Cancelling Turn without guessing which state produced its public running status. The same indexed state decides competing admissions and recovery after reopen.
