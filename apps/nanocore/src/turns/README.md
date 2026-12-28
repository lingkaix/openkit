# Turns

This directory owns the commands on a Turn: start, stop, and steer.

## Entry files

- `turn-commands.ts` runs start, stop, and steer.
- `turn-admission.ts` admits a Turn.
- `turn-steer.ts` steers a running Turn, delegating in-transaction History writes through `../history/history-tx.ts`.
- `turn-error-presentation.ts` projects stored Turn failure causes into closed user-facing error summaries.

Read the [source guide](../README.md) first.
