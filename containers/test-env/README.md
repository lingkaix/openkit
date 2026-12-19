# Test Execution Environment Image

This image is the authoritative environment for ordinary deterministic repository checks. It is not a release artifact and is never deployed. It is not mandatory for ordinary development: a developer host is the primary path, a Worker Agent sandbox is permitted, and CI runs every gate here. Docker-driving and explicitly opted-in real-runtime or provider gates remain host-placed.

The three permitted environments may disagree. Both labelled results stand. An image pass after a host failure is a second opinion, not a repair: take it only with an explicit `OPENKIT_TEST_USE_IMAGE=1` invocation. Nothing in the runner retries a failed check in this image automatically.

The point is that this Dockerfile, rather than the host, decides what a check may do when the image is the selected environment. Binding a loopback listener, creating a symlink, and signalling a process the test itself spawned are capabilities of this image on every machine and every runner.

## What It Provides

Node.js 26.13.1 from the same digest-pinned `node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1` line as `containers/workers/Dockerfile` `FROM … AS worker-common`, pnpm, Git, jq for the deployment fixture's real OCI index parsing, Python 3 for its supervisor release-metadata lookup, the exact NanoHost-scoped Rust toolchain (`RUST_VERSION`, mirrored from `apps/nanohost/mise.toml`), the C/C++ build tools NanoHost Cargo compilation requires (`gcc`, `g++`, `make`, `cmake`, `pkg-config`, `libc6-dev`), and a Playwright Chromium install at `PLAYWRIGHT_BROWSERS_PATH` are the image contents. This image is an internal sibling of `worker-common`, not a derivation: it MUST NOT be built `FROM worker-common`, and a Node digest that does not equal the worker common stage is a mirror failure repaired in the same change. Contents come from what the gates execute rather than from what a developer might reach for at a shell, and `smoke.sh` checks that required set with no optional entries. The image also seeds the SHA-256-verified vendored IPADIC archive at `LINDERA_BUILD_DICTIONARY_CACHE_DIR` for Retrieval Kernel builds. No dictionary download occurs in ordinary gates. Rust is present so ordinary `turbo run build|test|lint|format` can execute `@openkit/nanohost` Cargo scripts inside the image. Xvfb is not installed because no gate uses it.

The image also contains the checksum-pinned offline `zizmor` workflow linter and pinned `actionlint` expression checker from `scripts/security-tools.json`. Corepack and rustup bootstrap bytes are checksum-verified; the browser package uses `npm ci --ignore-scripts` with its committed lock. Chromium bytes come from the digest-pinned Playwright supplier image rather than an unverified browser download. Only Chromium, its headless shell and FFmpeg are copied; the runtime still uses the Worker Node digest.

The deterministic native-credential scenario also requires the real Docker CLI, AWS CLI, kubectl and OpenSSH clients. `scripts/native-client-tools.json` pins each official supplier, checksum and publication date; the small downloader reuses the existing integrity verifier before any package installation or archive execution. AWS retains its full bundle and executable modes. Installed package and CLI versions are checked, and smoke fails on missing clients. These clients use synthetic credentials and loopback fake services: no Docker daemon, socket, cloud account or live cluster is required. Google remains the repository's locked Node Google Auth library consumer, not an added Cloud SDK. Normal NanoCore test setup builds the repository's credential helper and supplies its canonical alias in the invocation-private temporary directory; the original six-client scenario and its deadlines remain unchanged.

No worker runtime is installed. Codex and OpenCode were here when this was a developer toolbox, and no in-image gate used either: the checks that drive a real runtime run on the host under `scripts/test-env.sh host`. Installing one would also put its release cadence on the critical path of every unrelated gate, because a runtime version bump changes this Dockerfile and therefore the image tag.

Two declarations exist for the execution contract rather than for the tooling:

- `OPENKIT_TEST_EXECUTOR=1` marks the image. `scripts/test-env.sh` reads it so an `any` check already inside the image validates the baked digest and labels the result `OPENKIT_TEST_ENVIRONMENT=image`.
- `npm_config_store_dir=/pnpm/store` fixes the pnpm store at a stable path so a caller can mount a cache volume over it.

## Commands

Nothing here needs to be invoked directly for ordinary development. `pnpm test`, `pnpm verify`, and the other ordinary deterministic root gates run on the host by default; see the command table in `README.md`. CI runs those same gates inside this image. A host second opinion is `OPENKIT_TEST_USE_IMAGE=1`.

To build or smoke the image on its own:

```bash
scripts/docker/build-image.sh test-env
scripts/docker/smoke-image.sh test-env
```

`scripts/docker/test-image-tag.mjs` prints the content-addressed tag that `scripts/test-env.sh` and CI both resolve. The tag is a digest of `containers/test-env/Dockerfile`, `containers/test-env/smoke.sh`, `apps/web/package.json`, the browser package and lock, the security-tool installer and pin manifest, the native-client downloader and pin manifest, the dictionary supply script, and the vendored archive and COPYING notice, so a tree can never be tested against an image built from different image or Playwright package inputs. Changing the Dockerfile (including the Rust pin) changes `OPENKIT_TEST_IMAGE_BUILD_INPUT_DIGEST` and forces a rebuild and republish of that digest tag.

When `scripts/test-env.sh any` is invoked from inside the image, it compares the image's embedded build-input digest with the digest of the current mounted tree. A mismatch exits before dependency installation or the requested command, so an already-running stale image cannot validate a newer tree.

## What Does Not Run Here

Checks that drive Docker or a real worker runtime themselves run on the host: the NanoCore restart gate, the real-codex smoke, the real-provider, real-subscription, and real-task-mode gates, and the container build and smoke scripts. Placing a container-orchestrating check inside a container would require a Docker socket this image deliberately does not receive, and a real-runtime check needs a CLI and credentials that belong to the developer's machine rather than to a shared image. `scripts/test-env.sh host` guards that boundary.

## Related Design

- Owning decision: `docs/toolchain.md` Test Execution Environment
- Image catalog and build scripts: `containers/README.md`
- Test matrix, verification gates, and placement: `docs/cookbooks/testing-and-verification.md`
- Container rule, platform-divergence rule, and oracle classification: root `AGENTS.md` V-8 and V-10, and `docs/roles/test-author.md`
