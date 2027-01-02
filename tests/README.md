# Repository Test Support

This directory owns repository-level tests, shared cross-package test support, smoke checks, and L6 story artifacts that do not belong to one app or package.

Package and app unit, contract, integration, and browser tests remain with their owning package or app. Root tests must not duplicate a lower-layer invariant or turn shared support into a parallel product implementation.

## Layout

- `check-commit-msg.test.mjs` checks the commit-message command and its metadata-only mode with in-memory fixtures.
- `biome-check.test.mjs` checks the repository Biome guard, including zero-file refusal, colored checked-file summaries, per-channel complete lines and split CRLF summaries, byte-for-byte long-line forwarding on either channel under a 64 MiB old-space cap, streamed large output, live progress, signal termination, and pinned Biome scope behavior in a checkout beneath `temp` with checkout-local temporary evidence excluded.
- `ci-shard-run.test.mjs` executes the shard evidence wrapper in temporary workspaces. It checks unchanged uninstrumented execution, preserved command output and exit status, explicit incomplete/completed/failed states, an unwritable evidence directory, a short marker write, a 64-byte file write that still exits 153, fixed disk-log labels with an unreadable private name omitted, periodic byte and inode samples, and inherited worker settings.
- `generate-ci-nanocore-timings.test.mjs` checks full-log TAP duration parsing, per-file rounding and ordering, source-run projection, median fallback derivation, merged-report exclusion, and duplicate-shard refusal against tiny text fixtures.

- `app-image-entrypoint.test.mjs` checks App proxy routing, shared upstream idle keep-alive ordering against NanoCore's configured timeout and socket buffer, process supervision and the packaged Node healthcheck against both public surfaces. Its lifecycle cases require Bash with `wait -n` support.

- `openkit-skill-interface.test.mjs` exercises explicit named-token selection, named-slot deletion, endpoint isolation, secret redaction, server denials, bundled token creation, rotation, and bootstrap with both macOS and Linux credential paths on either POSIX host. Its isolated minimal-host fixture makes machine-id files and keychain executables unavailable, and uses the child's temporary-home fallback seed for parent readback.
- `security-credentials.test.mjs` independently checks the staged hook and shared redaction against genuine-shaped synthetic forms and marked-fake controls. `security-patterns.test.mjs` distinguishes known forms from ordinary Bearer prose and URL source templates while preserving broad literal redaction. `security-findings.test.mjs` checks exact K/C clearance bindings, multi-platform siblings, expiry and independent review. `security-register.test.mjs` checks strict gzip/base64 decoding, the 4 MiB decompressed bound and generic refusals. `security-register-cli.test.mjs` exercises both real CLI admission paths with synthetic external observations, preserving raw JSON and exact-finding gate refusals. `security-scan.test.mjs` checks native OSV/KEV shapes, exact purls, severity deltas, offline matching from a tiny local cache without proxy traffic, and installed npm image-admission binding on both architectures, including missing-clearance and malformed-source refusal. `security-workflows.test.mjs` checks readonly admission before writers, explicit source bounds, current-attempt immutable-digest consumption and diagnostic-only daily scanning. Fixtures use synthetic credentials and public advisory metadata, not private register records.
- `security-integrity.test.mjs` follows parsed release configuration for per-subject SBOM delivery, tag-only signing authority, terminal verification and the App's embedded inventory. `security-sbom.test.mjs` preserves exact native purls/versions and qualified siblings and refuses incomplete inventory; it also runs the image's pinned osv-scanner over a synthetic image archive and requires installed JavaScript beside OS inventory. `security-provenance.test.mjs` checks fixed native verification constraints and complete controlled-file/index/platform subjects; synthetic unit subjects are not cryptographic-positive or official-release evidence. `security-opaque.test.mjs` binds the engineer-reviewed OpenShell Gateway pinned in [`apps/nanohost/openshell/release.json`](../apps/nanohost/openshell/release.json) per target and preserves explicit unknown composition/version-only lookup with no clearance or purge authority. `security-cdx.test.mjs` admits standard native file/OS descriptors without weakening software library/application purl/version requirements, including exact Go stdlib prefix equivalence. `security-descriptors.test.mjs` preserves parent-owned JS entrypoint package.json files as descriptors without inventing coordinates or hiding an unknown independent installed package.
- `nanocore-coverage-merge.test.mjs` runs one NanoCore test file with the real configuration and merges its report in the same checkout, without the caches of Vitest. It also takes the coverage out of the report and requires that the loaded source still counts.
- `story-metadata.test.mjs` provides focused unit coverage for the shared YAML Story reader in `scripts/lib/story-metadata.mjs`.
- `toolchain-version-mirrors.test.mjs` checks the configuration invariants owned by `docs/toolchain.md` Toolchain Provisioning Boundary, Test Execution Environment, and Version Maintenance: `.mise.toml` defines no tasks; every mirrored Node and pnpm declaration across `.mise.toml`, root `package.json`, `.node-version`, `.nvmrc`, and `containers/test-env/Dockerfile` names the same exact version; the Biome pins in `.mise.toml` and root `package.json` agree on the exact supported version; `.github/workflows/ci.yml` does not provision Node or pnpm itself or bypass the NanoHost-scoped Rust pin with `rustup`; every `any` CI gate runs inside the test execution image; and the admitted NanoHost installer `host` leaf runs in its named non-container job. It asserts configuration values rather than document prose, so it stays inside the `AGENTS.md` rule against asserting source text.
- `release-ci-reuse.test.mjs` uses HTTP fixtures to verify exact-commit dispatch and main-push evidence, latest attempts, complete pagination, and conservative API failure. `release-workflow.test.mjs` verifies tag-only per-job reuse, shell fallback, a single lifecycle-free verifier install, and preserved explicit publication/packaging obligations against the recorded main baseline. `release-notes.test.mjs` checks that `scripts/release-notes.mjs --check` rejects a missing file, a missing heading, an extra level-2 heading, an empty section, a duplicate heading, a tab after `##`, a leading space before `##`, an empty `##`, a fence opener, and a setext underline, and accepts a valid file. It also requires equal notes for an initial publication and a same-tag reuse, and checks `--compare-body` against one matching body and one differing body. A publisher/verifier pair each runs `release-record.mjs --annotate-records` on its own records, then renders once and compares equal; a second annotation refuses.
- `release-cli-entry.test.mjs` spawns every script invocation that only a tag push runs, as derived from parsed workflow configuration, with a missing-input probe per mode, and requires a clean refusal instead of exit 13 or an unsettled top-level await. The SBOM CLI prints a refusal reason only for its own fixed messages. Normal workflow_dispatch gates never run these publication jobs, so this is where an import cycle back into an active CLI entry is caught.
- `release-workflow.test.mjs` expands candidate platform, index and installer matrix job names from parsed workflow configuration and the image catalog; every required observation must have exactly one match, and both installer runners must be required. `release-registry-evidence.test.mjs` exercises the real same-run dependency observer with recorded-shaped API reads and refuses every missing or failed required job, stale attempts, incomplete pagination and duplicate observations.
- `release-preflight.test.mjs`, `release-image-state.test.mjs`, `package-release-assets.test.mjs`, `release-workflow.test.mjs`, and the isolated `support/nanohost-release-installer-live.sh` gate enforce release identity, registry failure handling, portable Skill and both-target NanoHost reproducibility and packaging, digest-pinned inputs, both-target fixed-path installer safety, and the candidate-smoke-promotion workflow structure that `docs/cookbooks/release.md` describes.
- `nanohost-core-time-limits.test.mjs` checks every cross-tree time-limit relation and multi-step sum between `apps/nanohost` and `apps/nanocore` (silent reconnect budget vs Core Host lease, shared admission storage budget + predecessor ping vs Host answer limit, exchange write and shared readiness request budgets vs Host answer limit, and startup vs rebuild hard bound), plus negative-control perturbations for each relation. It takes the exchange interval and the class deadlines from `docs/core/nanohost-object-contract.json`, where the Host reads them too.
- `nanohost-transport-assumptions.test.mjs` verifies that the retained stock buffer evidence belongs to the selected OpenShell source commit, detects corrupt or stale evidence, and checks finite contribution arithmetic. It does not certify the semantic memory bound; Cargo-owned adapter regressions and the opt-in stock probe remain under `apps/nanohost`.
- `nanohost-release-installer.test.mjs` registers its staging safety test only on Linux through a pre-run `process.platform` predicate. The NanoHost Distribution owner admits only Linux distributions; its staging exemption skips runtime host probes while retaining the installer boundary. Its x86-64 staging case verifies target payload bytes without host or service effects. POSIX checker-boundary fixtures remain in `host-profile-v2.test.mjs`.
- `support/` contains cross-package test data and setup support with demonstrated consumers. `posix-process-observation.mjs` is the shared observation-only POSIX process-tree reader used by Core and Web harness cleanup proofs.
- `smoke/` contains built-artifact health checks.
- `stories/` contains versioned L6 Story Markdown artifacts.

The finite governance contract tests project declared document and role seams. They check registration and instruction consistency, not semantic completeness, live dispatch, fresh attention, or operational effectiveness; independent artifact review supplies the relevant engineering judgment.

The administrator CLI catalog tests consume the shared Kernel definition keys and retain their complete catalog and duplicate checks. Cross-projection result and stored-record behavior is a NanoCore composition proof; a test-local disposition list does not replace that proof or an actual Web journey.

## Commands

See [`docs/cookbooks/testing-and-verification.md`](../docs/cookbooks/testing-and-verification.md) for the full test matrix, `any`/`host` placement rules, and root verification gates (`pnpm -w test:unit`, `pnpm -w test:e2e:web`, `pnpm run test:ci`, `pnpm verify`).

For the root `tests/*.test.mjs` suite on a local worktree (not a replacement for `pnpm -w test:unit`), ensure the pinned toolchain is on `PATH` and run:

```bash
pnpm install --frozen-lockfile
pnpm -w test:root
```

`test:root` first runs `build:openkit` to compile the Node inputs and generate and verify the administrator CLI. The CI root shard prepares these inputs in its own checkout. CI builds additional native inputs that the local build never compiles, so `test:root` then runs the root inventory's `tests/` files except the declared native-requiring files (`nativeRootFileReasons` in `scripts/release-tests.mjs`), printing each exclusion with its reason; those files run in the CI root shard. For a focused shard of individual files, run `node --test tests/<file>.test.mjs` after the same input build.

Run the Story schema L0 check and focused parser unit test directly:

```bash
node scripts/validate-story-schema.mjs
node --test tests/story-metadata.test.mjs
```

The app-owned L3 opt-in real-runtime and real-provider gates are listed in [`docs/cookbooks/testing-and-verification.md`](../docs/cookbooks/testing-and-verification.md) and documented in `apps/nanocore/README.md`.

## Release-round acceptance instrument

`support/release-round.mjs` is a Node 26 instrument for Worker qualification and shared release-round support, with the matrix owned by `docs/cookbooks/release.md`, with evidence obligations owned by `docs/cookbooks/persistent-live-acceptance.md` and `docs/roles/test-author.md`.

Use one private JSON parameter file and a new private evidence directory; authorize the declared live effects separately before executing the first two commands.

```bash
node tests/support/release-round.mjs --help
node tests/support/release-round.mjs prepare --target example-host --params /example/private/params.json --evidence-dir /example/private/round
node tests/support/release-round.mjs round --target example-host --evidence-dir /example/private/round
node tests/support/release-round.mjs summarize --evidence-dir /example/private/round --adjudications /example/private/checks.json
```

`prepare` refuses an existing evidence directory. It pins the instrument, the parameters, and the candidate checklist blob. Compatibility follows the matrix revision `13-row-deepseek-refusal`, not equality with the whole cookbook at HEAD. An incompatible scenario revision is refused before the evidence directory is created. Worker-only preparation launches no browser because no qualification case uses a deciding browser observation. It records changed Worker input paths and unchanged NanoHost attribution. Live preparation requires the published `releaseTag`; offline historical summaries may report its absence as unavailable.

`round` requires completed preparation and admits one writer. Before `round`, place `admitted-thread.json` in the evidence directory with `{ "threadId", "workspaceId" }` for one existing Workspace Thread. The refusal setup reads that Thread and records ownership. The refusal probe does not call `thread.create`. On completion `round` generates the offline summary and per-case rows. `summarize` refuses an incompatible checklist or scenario revision, including a sixteen-row round, before it replaces `summary.json`, `cases.md`, `row.md`, or `manifest.json`. `round` and `summarize` return nonzero unless all thirteen rows pass. The runner does not build an image or replace a container. It runs Codex, Pi and OpenCode V2 A–D as three concurrent runtime groups, plus one DeepSeek pre-effect refusal, within admitted capacity, then telemetry and cleanup.

`prepare` defaults to Worker-only purpose and makes no browser launch. For a browser-dependent catalog story, use `--purpose browser-story`: preparation must retain successful blank-page launch and session closure in `browser-preflight.json`. Failed launch, timeout, exception or failed close prevents `prepare-complete.json`; inspect that retained failure before a fresh attempt. This shared prerequisite does not perform or judge the story.

`round` can outlive the operator's shell call and must be launched as a process that survives the operator's shell call, in its own session, for example with Python `subprocess.Popen(..., start_new_session=True)` or `setsid`. Supply standard input from the null device, append output to a private process log such as `/example/private/round-process.log`, use the declared protected operator environment, and record the round process's exit status in that log.

A failed or refused independent scenario does not authorize a retry or stop unrelated scenarios; an unknown mutation outcome seals the entire round for inspection, and the start receipt refuses a second invocation.

All original parameter keys below are required; the additive `releaseTag` is required for new live preparations. Objects are closed, and unknown keys, secret-shaped content, arbitrary commands and alternate endpoint paths are refused; the synthetic fixture in `fixtures/release-round/synthetic.mjs` shows the complete shape using `staging.example.invalid` and invented values.

| Group | Required fields |
| --- | --- |
| Identity and scope | `roundId`, full `candidateCommit`, expected `checklistBlob`, `scenarioRevision`, neutral `evidenceAlias`, `workspaceId`, `protectedIds`, effect-specific `authority` references, pre-round `knownReferences` |
| `cli` | Absolute `executable`, protected `credentialFile` path, HTTPS `origin` with no credentials, path override, query or fragment |
| `deployment` | `sshAlias`, `machineId`, `container`, `imageRepository`, `configurationDigest`, `nanoHostDigest`, `workerDigest`, `appImage`, `webIdentity`, `componentCommits`, `componentPaths`, `diagnosticUnit` |
| Component maps | `componentCommits` and `componentPaths` each have `nanoHost` and `worker` |
| `runtimes` | Exactly `codex`, `pi`, `opencode`, and `deepseek`. Codex, Pi and OpenCode each require `agentId`, `profileId`, `modelId`, `configurationVersion`, `marker`, and `filename` for cases A–D. DeepSeek keeps the same closed fields; its `agentId` and `profileId` select the disabled Worker for the single pre-effect refusal row, and its `marker` and `filename` are unused by that row. |
| `issue` | Independently verified `repository`, `number`, `title`, `state` |
| `bounds` | Positive bounded `readAttempts` (at most ten), `pollMs`, `observationMs`, `processMs` |

Live preparation requires exact SHA-256 configuration, NanoHost, and Worker pins. A value that is not that digest form appears as `unavailable` in the public row.

The public row hashes the scenario-revision description.

Changed NanoHost inputs still refuse preparation and require the maintained NanoHost build/install and Initial NanoHost Provisioning procedure; this runner does not build or restart NanoHost.

`appImage` is the exact App image identity that the deployment runs.

`webIdentity` is the exact Web identity that the deployment serves.

The operator copies both from the retained update receipt or the retained installation record.

When `appImage` or `webIdentity` is not a SHA-256 digest, the public row shows `unavailable`.

The runner does not convert an OCI manifest digest and a local image id into each other.

Every host batch and administrator CLI call checks the declared machine identity and round-owned Thread scope. Credentials are opened only through a regular mode-0600 path, passed to the existing CLI in memory, redacted from saved outputs, and scanned when the round exits.

The public `thread.items` operation accepts an optional decimal-string `cursor` and honors the existing `limit`, retaining the complete log with `nextCursor: null` when both are omitted; the release-round client still refuses unexpected continuation as incomplete, while complete Turns are read from the dashboard and then `turn.read`.

`summarize` is offline and writes only derived evidence projections, validates pins and closed-window coverage, recomputes Artifact bytes and origins and the deciding public-record predicates, and proposes non-pass outcomes with evidence references.

An independent checker supplies a JSON array of `{ "scenario": "pi.A", "code": "E", "reference": "example-accepted-boundary", "checker": "example-checker" }` entries for non-pass rows only; allowed final codes are `K`, `E`, `N`, `T`, `I`, and known references must predate the round.

An adjudication for a mechanical `P`, a duplicate adjudication, or promotion of missing evidence to an observed failure is refused. A missing adjudication leaves the round unclassified. Final `I` and `T` rows leave the round incomplete.

`summary.json` retains complete private classifications, evidence references, transport coverage and Worker failures by distinct failed Turn; `cases.md` contains thirteen per-case public rows (twelve A–D rows and `deepseek.refusal`); `summary.json.publicRows` supplies the bounded notes projection. `row.md` retains the aggregate seven-column diagnostic projection with neutral receipt/check aliases and the SHA-256 of `manifest.json`.

The manifest hashes every retained source evidence file and the checker inputs, excluding the derived `summary.json`, `row.md`, `cases.md`, and `manifest.json` to avoid recursive hashes; preserve the private bundle in existing access-controlled storage before temporary files expire.

Client, proxy, App, external MCP and sampled health observations remain separate; missing diagnostic coverage is `unavailable`, not a covered zero, and sshd diagnostic lines do not count as product resets.

Run the local stand-ins without network, SSH, a real CLI or credential files:

```bash
node --test tests/release-round.test.mjs tests/openkit-public-redaction.test.mjs
node scripts/validate-test-governance.mjs
```

The root `lint` task runs workspace package lint tasks and does not cover this root test directory; run scoped `biome check` over the entry point, three helpers, fixture and test file using the repository's pinned Biome version.

These stand-ins prove instrument behavior and record mapping. An independent reviewer must inspect the actual driver, effect boundaries, and outputs before its admitted commit and digest decide a counted live round.

## Release Cadence Checks

`pnpm test:ci` executes overlapping Vitest suites once with coverage and TAP skip enforcement, runs distinct native/catalog suites through the same skip/failure guard, and runs root tests and the existing generated-Skill check. Before substitution, and after suite-selection or command-input changes, `node scripts/release-tests.mjs --inventory-only` compares actual collected file/case inventories with and without coverage. Routine `test:ci` uses that admitted recipe and does no duplicate collection. Collection failure or missing cases fails closed. Offline regressions inject command failure and undeclared skips into the same guard. This command builds required dependencies and performs no release effects.

Admission falsifiers execute the production runner in child processes with captured output. They assert its actual success, failure and skip-rejection results without exposing deliberate fixture TAP as outer root results. Package fixtures use the repository's pnpm pin and require rejection of nonzero command status. Root composition regressions retain rejection of real undeclared Node skips with default, spec and TAP reporters under both `FORCE_COLOR=1` and `NO_COLOR=1`. Plain and ANSI-decorated TAP retain the same file-bound authorization rules.

`release-publication-check.mjs` consumes a private current observation snapshot, not a producer verdict. Its grant binds the asset set and approved publication-input fingerprint. It independently reads publication job blocks, invoked scripts and their current static dependencies from Git at the exact release commit, retains blob identities, and compares the actual fingerprint with the approved one; matching snapshot fields alone cannot prove the bytes. The NanoHost compiled-input portion uses the locked offline Cargo test-binary build described in `scripts/README.md` and binds dep-info for the same-package targets and default-feature configuration Cargo actually compiles. Missing, untracked, absolute, repository-escaping and symlinked inputs, build scripts, and incomplete Cargo observation are refused. It checks exact-P review/main membership, successful run/jobs, reconciled blocker triage, unused or admitted immutable-retry identities, the declared observation validity without a fixed one-hour cap, and the stable and Latest flags. It admits a direct stable tag only and never tags or publishes.

`release-manifest.test.mjs` checks the raw bytes of `scripts/release-notes.mjs` against the pinned SHA-256 of the proved baseline blob at commit `23f3e2dc`. Any byte change fails this check. A shallow checkout needs no historical object for this frozen-input regression; the live publication checker still requires the exact Git commit.

`release-record.mjs --manifest-output` uses existing image records and portable checksums. The `assertions` JSON contains exact `sourceCommit`, `appDigest`, `previousAppImageId`, true `migrationFree`, `configurationCompatible`, and `retainedDataCompatible`, `recovery: "previous-image-compatible"`, and neutral reviewed `provenance` alias. Before `v0.1.0`, a prerelease may instead declare the disclosed pre-stable reset: false `migrationFree` and `retainedDataCompatible`, a boolean `configurationCompatible`, and `recovery: "pre-stable-reset"`. A fresh install, which is v0.2.0 or a `v0.2.0-rc.N` candidate, omits `previousAppImageId` and `recovery`. It sets `migrationFree` and `retainedDataCompatible` to false, sets `configurationCompatible` to the evidenced boolean, and omits `forwardMigration`. Unknown authority-bearing assertions refuse. `previousAppImageId` is the actual Docker image ID, while `appDigest` is the published OCI index digest; they are not interchangeable. Use `--compare-manifest FILE` with the same generation inputs to verify downloaded bytes against the publication facts. The manifest does not replace host assessment. `--draft-input` generates the existing two-section reviewed input from nonempty `changes` and `knownIssues` arrays. `--header` and `--qualification-summary` extend notes with existing compact evidence; post-publication closeout stays in the private release record.

`release-update-app.mjs` exposes the App procedure for offline composition tests. Its CLI requires explicit target, private params, a separate protected `--deployment-record` artifact, and a new evidence directory, then refuses until an exact live platform-identity adapter is supplied. The App owner admits the bounded administrator-run path. Private parameters additionally pin `helperSha256` from the verified target operations archive; the injected adapter must read the retained `a1` deployment artifact separately from params and observe its exact physical target before App operations. Its core fields are `reference`, `sshAlias`, canonical `origin`, `machineId` and `container`; `grant.deploymentReference` binds that record. The adapter rechecks the binding, physical target and current retained administrator grant immediately before start. Tests prove idle refusal, complete prepared-summary bindings, installed/preparation helper identity, grant revocation and target changes, pinned receipt identity, single submission, honest unknown results, exact component identity, and selected retained Workspace reads. It neither implements NanoHost replacement nor grants Worker activation approval.

Run the focused offline checks:

```bash
node --test tests/release-publication-check.test.mjs tests/release-manifest.test.mjs tests/release-tests.test.mjs tests/release-update-app.test.mjs tests/release-round.test.mjs tests/release-notes.test.mjs
```

`retrieval-packaging.test.mjs` verifies the exact vendored IPADIC archive, offline cache population/reuse, exact COPYING notice, corrupt-cache refusal without replacement, and upstream missing-crate notice provenance. It performs no network requests or container effects.

## Temporary fixtures

Core and Workspace tests qualify the complete current journals. Keep fresh schema, native publication, current constraints, failure and physical-lifetime checks.

Every Vitest config uses `support/vitest-global-setup.mjs`. Before workers start, it creates one private run directory below the caller-selected temporary directory and sets TMPDIR, TMP and TEMP to it. Normal teardown removes that directory after passing or failing runs, then restores the previous values; the process exit path and SIGINT, SIGTERM and SIGHUP listeners synchronously reclaim it when termination bypasses teardown. Tests still close their resources and remove their own directories in afterEach or afterAll; run teardown is the containment backstop. A SIGKILLed runner cannot execute any in-process reclamation, so its directory needs external temporary-storage reclamation.

`vitest-temporary-directory.test.mjs` runs the real fork pool in single-suite and multi-project modes, with successful and deliberately failed subjects. It verifies the workers used the private directory and that teardown leaves no entries in its parent. A hanging-run regression sends SIGTERM to a real runner and requires the invocation directory and a deliberate fixture leak to be reclaimed. The same check loads each actual Vitest configuration in a bounded process and requires the shared setup first. This bounded regression does not scan shared temporary storage or fail existing suites merely because the backstop has work to remove.

CI partitions NanoCore into eight Vitest file selections and Worker Shim into two without changing their suite selectors. NanoCore collection, execution and merge children use a default two-worker cap; every other owner keeps its existing worker settings. The completed three/four-worker comparison retained the default; no temporary comparison jobs remain. Partition collection compares covered and uncovered case inventories, execution preserves duplicate case counts, and the merge requires the complete disjoint file union and a coverage number of the whole package. A missed threshold is named and does not fail the merge. Root regressions cover missing and duplicate partitions, changed inventories, failure and skip propagation, and an eight-file real Vitest coverage merge that names a deliberately missed threshold, the readable error of a run without a failed case, and an actual child-environment cap check. CI timing evidence uses all original-owner reports, including failed cases; modeled balance is not measured completion. Shared-build regressions prove real Turbo output restoration without another build, changed-source refusal of stale outputs, exact SHA/attempt artifact wiring, retirement of temporary probe jobs, and CLI/environment worker agreement. Full-green timing acceptance includes build sharing and the whole-owner coverage merge.

The release-round issue-read scenario proves read-only completion from complete retained Tool-call coverage. Its accepted GitHub read identities are issue_read and get_issue; any other completed GitHub Tool prevents that scenario from passing. Retired catalog approval lists do not classify effects or supply proof. Missing coverage remains incomplete.
