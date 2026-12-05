# Protocol Package

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Author schemas in TypeScript and Zod. Keep schema files free of business logic and runtime-specific adapters.
- Prefer discriminated unions and closed enums.
- Generate JSON Schema from the Zod source and keep generated artifacts in sync.
