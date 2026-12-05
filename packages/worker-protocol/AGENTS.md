# Worker Protocol Package

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Author schemas in TypeScript and Zod. Keep this package backend-neutral and runtime-adapter-neutral. Do not import NanoCore app internals, worker sidecar internals, OpenShell clients, Codex adapters, or storage code.
- Keep schemas focused on canonical OpenKit records, not runtime-native output shapes. Prefer discriminated unions and closed enums for worker-originated records.
