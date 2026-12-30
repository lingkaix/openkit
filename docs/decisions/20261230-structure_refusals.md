---
status: Accepted
id: structure_refusals
date: "2026-12-30"
level: L1
decider: LINE-M with SUPERVISOR
ruling: "Independent additions to the existing structure check, b5b28115"
discussion: "rc10-structure-refusals-1229, December 29, concurrent changes to retired file and symbol checks"
supersedes: none
---

# Retired files and symbols have independent entries in the structure check

## Question

How can two changes prevent the return of unrelated code without both editing the same checker and test?

## Options

- Keep adding conditions to the checker. Each independent deletion would wait for the previous writer to release both files.
- Put all entries in one data file. Concurrent changes would still need a single writer.
- Give each change a separate data file and use the existing traversal and test. This lets the changes land in either order.

## Criteria

P-2 requires one writer per path. Q-7 requires review of mechanical checks. P-30 requires a real failure that the rule detects. Engineering Doctrine D-P6 and D-P11 favor a single owner and verifiable rules.

## Choice

The structure check reads independent JSON files. A rule names the file, word or literal that must stay absent, its scan scope and any allowed modules. The reader rejects missing or malformed input. The checker still owns contextual rules, including the import and route patterns.

## Premises

The production scan skips generated code, test support and fixtures. The normal repository command also checks named files directly, including Rust and build setup. Restricting both to production TypeScript would lose those checks. Requiring the named paths in every fixture would prevent an isolated tree from testing its own sources.

## Effects

- `scripts/check-structure.mjs` evaluates the entries in `scripts/structure-refusals/`. The lifecycle check, syntax checks and baseline keep their existing scopes.
- `scripts/README.md` describes the file format and the distinction between a production scope and named files.
- `tests/check-structure.test.mjs` verifies that two independently added files take effect together, that an allowed neighbor remains valid and that invalid input stops the check. Existing refusal cases still run.

## Reasoning

Independent files remove the shared edit from an ordinary retirement. An explicit scope preserves the original distinction between inspection of a source tree and an obligation to read particular files. The historical Turn source with the retired envelope calculation failed the structure check before and after the move.
