# Core Client Package

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Validate Core protocol payloads with `@openkit/protocol` and NanoCore App API payloads with `@openkit/app-api-schemas`. Keep App API schemas out of this package.
- Centralize sequence handling and event decoding here instead of duplicating it in the UI.
