---
status: Accepted
id: generated_file_freshness_covers_protocol_schemas
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222 unit 12 generated freshness brief, 12-24"
discussion: "CLEAN-BASE-1222 generated CLI drift and canary schema-drift SD1"
supersedes: administrator_cli_comparison (only the script name and CLI-only scope)
---

# Generated file freshness covers the CLI and Protocol schemas

## Question

The administrator CLI already had a read-only byte comparison, but `check:repo` did not run it. Protocol JSON Schema files had a generator but no freshness comparison at all. How should stale checked-in generated files fail where the source change is made, without the check overwriting the checkout?

## Options

- Wire the existing CLI-only comparison into `check:repo` and leave schemas to their parity tests. Rejected: schema drift remains invisible, and parity tests cannot tell whether the checked-in artifact is current.
- Regenerate files in the pre-commit hook and compare with Git. Rejected: the hook would overwrite the checkout, mix generation with authoring, and repeat the failure mode rejected by `administrator_cli_comparison`.
- Add a second schema-specific freshness script beside the CLI script. Rejected: the same drift class would have two mechanics and two places to wire.
- Extend the existing read-only comparison into one generated-file check: build the CLI in memory, run the Protocol schema generator into a temporary directory, and byte-compare both checked-in inventories. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13. `AGENTS.md` Q-2 and DA-3: one owner for each generated fact, mechanical enforcement at the change, and no duplicate runner without present need.

## Choice

- `scripts/check-generated-files.mjs` is the single generated-file freshness check. It preserves the administrator CLI comparison with writes disabled and byte-compares the Protocol JSON Schema inventory after running its owning generator into a temporary directory.
- `pnpm check:repo` builds the CLI's compiled inputs, including NanoCore, then runs this check before later repository checks. Existing build and test commands use the same check rather than another mechanism.
- `packages/protocol/scripts/generate-json-schema.ts` accepts `--out-dir` so a check or test can write to a temporary directory. Without that option it remains the sole writer of the checked-in schema projections.
- The checked-in `turn.schema.json` and `event.schema.json` are regenerated so their closed objects admit the optional real `logicalModelId` field. The administrator CLI is regenerated because the root manifest embedded in it names the changed check script.

## Premises

1. The administrator CLI embeds the root package manifest and consumes compiled Core Client, Protocol, App API schema, and NanoCore outputs.
2. TypeScript/Zod is the machine-readable source for Protocol records; the JSON Schema files are same-release projections.
3. Before this change, a live Turn carrying optional `logicalModelId` failed the checked-in `turn.schema.json` and `event.schema.json` because those closed objects lacked the field; after regeneration the same fixtures pass.
4. A temporary output directory lets the schema generator prove freshness without changing the checkout.
5. The checked-in inventory comparison covers every file the schema generator currently writes. At this revision regeneration changed only `turn.schema.json` and `event.schema.json`; no other checked-in generated schema file was stale.

## Effects

- `scripts/check-openkit-cli.mjs` is replaced by `scripts/check-generated-files.mjs`; references in `package.json`, `scripts/ci-l0-l2.mjs`, `scripts/release-tests.mjs`, owner text, and root tests use the truthful name.
- `package.json` `check:repo` runs `pnpm --filter @openkit/nanocore build` and then `node scripts/check-generated-files.mjs` before `check-test-types`.
- `packages/protocol/generated/json-schema/turn.schema.json` and `event.schema.json` gain the optional `logicalModelId` property. No schema requiredness or other constraint changes.
- `skills/openkit-ops/scripts/openkit` is regenerated only because its embedded root manifest changed.
- `packages/protocol/src/json-schema.test.ts` positive Turn fixtures carry `logicalModelId`; `tests/generated-freshness.test.mjs` proves current bytes pass and stale CLI/schema copies fail, and pins the `check:repo` build-before-compare ordering.
- `packages/protocol/README.md` names the regeneration command and the root freshness check; `scripts/README.md` names the unified comparison.
- The earlier administrator-CLI decision remains valid in its read-only comparison and single-writer reasoning; only its old script name and CLI-only scope are superseded.

## Reasoning

Generated truth fails silently when only a later release test compares it. One read-only comparison at the repository gate catches the drift where it is introduced, while keeping the explicit generators as the only writers of checked-in files. Using temporary or in-memory output preserves the developer's checkout and makes the failing artifact exact. Covering the CLI and Protocol schemas in the same mechanism keeps one ownership rule for the same class of drift without hiding either generator behind a second generator.
