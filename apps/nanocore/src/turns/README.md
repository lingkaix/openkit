# Turns

This directory owns the commands on a Turn: start, stop, and steer.

## Entry files

- `../composition/turns.ts` binds `turn.start`, `task.start`, `turn.interrupt` and `task.steer`.
- `turn-admission.ts` admits a Turn.
- `turn-steer.ts` sends a live instruction into a running Turn. `createTurnSteering` is the handler for `task.steer`. It delegates in-transaction History writes through `../history/history-tx.ts`.
- `turn-commands.ts` admits a started Turn and records its input and a stop. It does not send the live instruction.
- `turn-error-presentation.ts` projects stored Turn failure causes into closed user-facing error summaries.

Read the [source guide](../README.md) first.
