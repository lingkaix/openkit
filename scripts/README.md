# Repository Scripts

These scripts implement the commands of the root `package.json`. Run the `pnpm` command where there is one. [The toolchain guide](../docs/toolchain.md) owns setup, tool versions and where a check runs, [the testing cookbook](../docs/cookbooks/testing-and-verification.md) tells which check you need, and [the release cookbook](../docs/cookbooks/release.md) gives the steps of a release. A comment in a script explains how it works; this guide says what it is for and what you must know before you change it.

Two directories have their own guide: [`docker/`](docker/README.md) for the images and the host helper of an App update, and [`host-worker-update/`](host-worker-update/README.md) for the update of a whole deployment.

## Setup And Placement

- `repo-init.sh` (`pnpm run init`) prepares a new checkout. `test-env.sh` puts a check into the place where it may run.
- `install-security-tools.mjs`, `install-document-reader.mjs` and `download-native-client-tools.mjs` install the tools that `security-tools.json`, `document-reader-tools.json` and `native-client-tools.json` pin. Change a version or a checksum only in these files. A checksum is verified before anything is unpacked.
- `retrieval-cargo.sh` runs Cargo for the Retrieval Kernel after `retrieval-dictionary.py` has verified the cached pinned dictionary offline or fetched and verified it on a cold cache miss, refusing any corrupt cached file unchanged. `retrieval-notices.py` collects the license notices of the locked crates and names each notice that is missing.

## Repository Checks

`pnpm check:repo` runs all of these, except where the table says otherwise.

| Script | What it blocks |
|---|---|
| `check-repo.mjs` | Runs every `pnpm check:repo` check whose inputs built, marks blocked dependents not run, and fails if any required check failed |
| `validate-doc-model.mjs` | A document outside the document families of root `AGENTS.md`, a wrong metadata field, a dead link |
| `validate-story-schema.mjs` | A Story that breaks the Story schema |
| `generate-doc-index.mjs`, `generate-truth-index.mjs` | With `--check`: a document index or truth index that is out of date. Without it they write the file. |
| `check-named-core-tests.mjs` | A Core anchor whose enforcer names a test file or a test case that does not exist |
| `check-truth-envelope.mjs` | Nothing yet. It reports duplicate rules, dangling links, missing enforcers and gaps, and counts the sentences outside the authority documents that state a rule. CI runs it for information. |
| `check-omni-validate.mjs` | Runs in CI only. It builds the pinned Omni commit and checks that its `validate` command exists. |
| `validate-agent-interface-reachability.mjs` | A return of agent interfaces that were removed |
| `validate-agent-session-terminology.mjs` | A term that the glossary has retired |
| `validate-locale-ordering.mjs` | `localeCompare` in production code of NanoCore and the packages. Use `compareCodeUnits` of the Protocol package. There are no exceptions. |
| `validate-openapi-codegen-imports.mjs` | See [Generated App API Code](#generated-app-api-code) |
| `check-replaced-error-cause.mjs` | A `throw` in a `catch` block that loses the original error |
| `check-package-boundaries.mjs` | A package that imports an app, and a schema package that depends on a runtime |
| `check-structure.mjs` | A new copy of a shared decision, a new import cycle or a [retired file or symbol](#retired-files-and-symbols). See the [toolchain guide](../docs/toolchain.md#structural-fitness-check). It also runs the lifecycle check below. D1 counts raw Web commands and request ID references outside the [sent change owner](../apps/web/src/app/sent-change.ts). The remaining file and operation pairs in the baseline can only decrease. |
| `quality-trend.mjs` | Nothing. It prints one non-blocking quality trend line for PR and L0-L2 CI runs and exits non-zero on unreadable or malformed inputs; [the toolchain guide](../docs/toolchain.md#structural-fitness-check) defines each number. |
| `check-lifecycle-contract.mjs` | Invalid lifecycle tables and differences between the frozen graph and Protocol registration. The runtime gate checks each transition and writer. |
| `check-web-e2e-texts.mjs` | A browser spec that looks for a text which the page, the server and the data of the spec cannot show any more. Correct the spec. There is no list of allowed texts. |
| `check-storage-path.mjs` | See [Storage Path](#storage-path) |
| `check-workspace-config-files.mjs` | Blocks retired configuration file names, operations and loaders in production. Only marker detection, template input and refusals may name `server.jsonc`. |
| `check-generated-files.mjs` | Rejects stale protocol schemas and administrator CLI bytes. With `--bundle` it first builds the ignored executable from the compiled inputs. |
| `check-test-types.mjs` | An omitted TypeScript unit test or an error in a test project |
| `check-migration-journals.mjs` | A migration journal whose entries are out of order or wrongly numbered, in any journal folder under `apps/nanocore/drizzle`; the rule is shared with the release preflight |
| `validate-test-governance.mjs` | See [Test Rules](#test-rules) |
| `check-workflows.mjs` | A finding of the pinned workflow linters, and `runner` in a context of a job where GitHub does not have it. It prints no text that could hold a credential. |
| `check-biome.mjs` | A Biome finding, and a run that looked at no file |
| `validate-operation-stability.mjs` | See [Operation Stability](#operation-stability) |

Two checks compare with a file of known old cases: `structure-baseline.json` and `storage-path-baseline.json`. `--update` only makes such a file smaller. More entries need an independent review (Q-7 in root `AGENTS.md`).

`check-commit-msg.sh` runs as a Git hook and checks a commit message against `CONTRIBUTING.md`. It never prints the message.

### Retired Files And Symbols

Add a uniquely named JSON file to `scripts/structure-refusals/` with the change that retires the code. The structure check reads every file there. Each file contains a nonempty array of rules.

```json
[
  { "scope": "apps/web/src/", "symbol": "oldRoute", "allowedModules": [] }
]
```

Use exactly one of `symbol` for a whole word, `literal` for an exact substring, or `file` for a retired production path. Symbols and literals match source text, including comments. List any exemptions in `allowedModules` as exact repository paths. A retired file uses `"scope": "production"` and an empty exemption list. An optional `message` explains the failure.

The string `production` covers the TypeScript files that the structure check scans. A directory ending in `/` or a single file narrows that scan. To require specific files outside that traversal, use an array of exact paths such as `["apps/nanohost/src/main.rs"]`. The normal repository command reads each named file directly. Reports and alternate roots retain the production scan without requiring those files. Keep checks that depend on syntax or context in the checker.

### Storage Path

`node scripts/check-storage-path.mjs [--root PATH] [--baseline FILE] [--update]` also runs before a push. It blocks NanoCore production code outside the storage mechanism that opens a database, starts a transaction, writes a receipt or an Audit row itself, or imports a removed client. It also blocks one more file that writes a table which another file writes. When it is right to split one writer into two files, raise the number of that table by hand, with an independent review.

### Generated App API Code

`validate-openapi-codegen-imports.mjs` rejects code of this repository that imports a type, a validator or a client generated from the OpenAPI document of the App API, by a relative path or through the exports of a package, and a generated module of that kind that only lies in one of our packages. It also rejects code that reads the schemas of that document to check values. Reading the document for a diagnostic is allowed, for example to count or name its schemas, and so is code generated from the API of somebody else. The check follows a value through variables, properties and destructuring inside one file. It does not follow a value through a function call.

### Test Rules

`validate-test-governance.mjs` reads the test files and blocks these cases:

- a test that uses a surface of one platform and declares no platform;
- an ordinary test that starts a container;
- a test that skips itself for another reason than its platform or an `OPENKIT_*` switch set before the run;
- a test outside `apps/nanocore/src/storage/` and `packages/storage/` that reaches the database directly or contains raw SQL;
- a NanoCore test outside the storage owner that uses the test support of storage. The files that still do are a fixed list that only becomes shorter (`docs/decisions/20261224-one_storage_rule_for_tests_and_their_support.md`).

The repository gate also refuses a Node test file that routine CI does not run exactly once. The root suite takes the JavaScript test files in `tests/`, `scripts/`, `containers/workers/` and `apps/nanocore/e2e/` (`rootNodeInventory` in `release-tests.mjs`). A test that starts a container needs its own job in the full gate. A file in another place can need Cargo or a container, so choose its runner: move it to one of these places, or add its place there. A TypeScript test cannot use `node:test`, because Vitest and Playwright own those files.

Prepare the state of a test through operations of its owner or through shared builders. The check sees literal code; it does not see SQL that is built at run time. It also prints how many raw SQL writes remain and which test files are long. Both are for information.

The repository gate also checks new and changed tests, specs and fixtures. W1 refuses direct SQL writes, including in storage tests. W2 refuses writes to configuration paths, JSONC files and `catalog.json`. Use an owner operation or a reviewed helper in `test-support/`. When a fault needs a direct write after valid setup, put `// write-time-exception: <what is damaged and why the owner cannot produce it>` after that write. This leaves all whole-tree checks in force. W3 keeps review IDs, round numbers and dated review names out of case and suite titles and new filenames. Cite the contract in a comment.

`changed-lines.mjs` selects the PR merge base and head or the push bounds. A new branch uses the default branch merge base. Locally it checks staged content and the working tree including untracked files against the merge base of `origin/dev`. At a dev landing set `OPENKIT_CHANGE_BASE` to the recorded previous tip. A missing comparison or shallow history fails the check.

With `--run -- <command>` it runs a test command and fails when a test was skipped without a declaration.

### Operation Stability

`operation-stability.json` holds the promise for every public operation. The meaning of a settled operation cannot change, an identity cannot disappear or be used again, and a deprecated operation still works. A new operation is not settled until its review says so; add its entry by hand. No command refreshes the file, because that could erase a promise. Until `v0.2.0` is tagged, `release-notes/v0.2.0-breaking-list.txt` can allow one exact change. The check reads the Git history, so it needs a complete clone.

## Security Checks

The [private additions workflow](../.github/workflows/README.md#security-checks) runs `check-public-added-lines.mjs` on added lines and new names in each introduced commit. It compares literals without regard to case and emits only fixed outcomes.

`check-security.mjs` (`pnpm check:security`) is the entry point.

- `--staged` looks at the staged content before a commit. `--base` and `--head` look at every pushed commit. `--release` looks at every file of one commit, at all lock files and at all workflows.
- `check-secrets.mjs` looks for known forms of credentials. A clean result does not prove that there is no secret. Revoke or replace a leaked credential first and record it after that. The forms come from `apps/nanocore/src/knowledge/credential-patterns.mjs`; `credential-patterns.mjs` only passes them on.
- `security-scan.mjs` reads the result of the pinned vulnerability scanner. Set `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` to use local data without a network. When lock files change, only new findings block.
- `security-findings.mjs` decides whether a finding is settled: by a current mitigation, by a reviewed statement that the product is not affected, or by an acceptance of the engineer for at most 90 days. That a fix exists settles nothing.
- `security-register.mjs` reads the private list of findings from `OPENKIT_SECURITY_FINDINGS`, as JSON or as `gzip+base64:<payload>`, at most 4 MiB after decompression. Without the list nothing is settled, so a release with a serious finding stops. No check prints the private text.

## Tests In CI

- `release-tests.mjs` runs the test suites (`pnpm test:ci`, `pnpm test:root`). `--node-inventory` prints which Node test files the root suite runs and which the full host gate runs.
- `ci-l0-l2.mjs` divides the suites into parts for CI and joins the results. The join fails when a file or case is missing or was run twice, so a new part never loses a test. `OPENKIT_CI_COVERAGE=off` runs the same cases without coverage.
- `ci-vitest-sequencer.mjs` spreads the NanoCore test files over the parts by the times in `ci-nanocore-timings.json`. A file without a time still runs. `generate-ci-nanocore-timings.mjs RUN_ID LOG [OUTPUT]` makes the times from the log of a run. The sequencer also names the latency tests, which run alone, one after the other.
- `coverage-numbers.mjs` prints the coverage beside its threshold. A number below the threshold does not fail the run; a missing number does.
- `ci-shard-run.sh` runs one part and keeps its exit status. While a command runs, it prints a line about memory, free bytes and free inodes every 15 seconds, without arguments, environment or paths. For the parts that need much disk it also keeps a log of free bytes and free inodes, and the marker `execution_result=incomplete` until the command has ended. A part that never returns therefore does not look like a success.
- `vitest-run-errors.mjs` prints the errors of a run that belong to no case, including each error's cause chain (such as an unexpected worker exit's file, exit code, and signal).

## Release

The release cookbook says when each of these runs. Publication itself happens only in the tag workflow.

- **Prepare:** `release-prepare.mjs` (`pnpm release:prepare -- --tag <tag> --previous-tag <previous-tag>`), `release-notes.mjs`, `release-preflight.mjs` (`pnpm release:preflight -- --tag <tag>`), `ci-premerge.mjs`, `release-coordinate.mjs`.
- **Build and pack:** `package-release-assets.mjs` (`pnpm release:package -- --tag <tag>`) reads its inputs from the chosen commit and not from the working tree. `release-candidate.mjs`, `release-app-native.mjs` and `release-image-state.mjs` handle the images by digest. `release-app-no-as-limit.c` is a fixture for the smoke of the native App image.
- **Check before publication:** `release-publication-check.mjs EVIDENCE.json` admits one direct stable publication, and `release-direct.mjs` builds its proof. The proof covers every file that the publication jobs read, so a change to one of these files makes an old proof invalid. `release-registry-evidence.mjs` and `release-observe.mjs` collect what the registry and GitHub say, and refuse evidence of another commit, run or attempt.
- **Security of the published files:** `release-security.mjs` scans the images, and `pnpm release:clear` (`release-security.mjs --clear`) verifies a named candidate plus build-mode `golden-path.yml` attempt, shares one CISA KEV snapshot across `check-security.mjs --release` and six-platform image admission, reconfirms both attempts after the scans, and emits the exact `OPENKIT_STABLE_RELEASE` grant string. `release-sbom.mjs` writes the list of components of each image and archive, with the names from `release-sbom-names.mjs`. The pinned OpenShell Gateway is opaque: its list says that its parts are not known. `verify-release-integrity.mjs` checks the lists, the checksums and the GitHub signatures. `verify-nanohost-release.mjs` checks a NanoHost archive and installs it into an empty directory.
- **After publication:** `release-promotion.mjs` turns a published prerelease into the stable version without a new build. It publishes only when the engineer has set `OPENKIT_STABLE_PROMOTION` to that exact tag and commit; `--check-only` publishes nothing. `release-post-smoke.mjs` and `release-scratch-smoke.mjs` look at a published App. `release-record.mjs` writes the manifest and the records. `release-update-app.mjs` holds the App step of the component update; its own command is turned off.
- **Shared:** `release-ci-reuse.mjs` finds a successful test job of the same commit, or of an ancestor commit that differs only in the single selected pending prerelease's `release-notes/<tag>.md` regular blob on `push` or a first candidate `workflow_dispatch` attempt, preserving original execution provenance. `release-safety.mjs` keeps credentials out of evidence, enforces bounded three-attempt retries with isolated downloads on outside reads, and makes sure that a write effect is tried once.

`./install.sh --check-host` in an unpacked NanoHost archive checks a host before an installation. Keep the `.tar.gz` beside the unpacked directory, and use Python 3.8 or later at `/usr/bin/python3`. The check changes nothing on the host. [The host manifest](../apps/nanohost/deploy/host-manifest.json) holds the requirements, and `DESTDIR=/new/path ./install.sh` writes the files into that directory only.
