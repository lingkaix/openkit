# Container Images

This directory owns OpenKit container image definitions.

The `app` runtime image includes Git because NanoCore resolves immutable repository HEAD commits and owns repository-backed workspace operations at runtime.

`images.json` is the machine-readable image catalog used by local Docker scripts and release workflows; its sole `anonymousPull: true` entry identifies the public base whose released digest must be inspected without registry credentials.

Use `scripts/docker/build-image.sh <image-id>` to build a local image and `scripts/docker/smoke-image.sh <image-id>` to run its smoke command.

`test-env` is not a release artifact but is not optional either: it is the test execution environment every repository check runs inside, owned by the Test Execution Environment decision in `docs/toolchain.md`. See `containers/test-env/README.md`.

The governed worker image ids are `worker-common` and `worker-runtimes`. `worker-codex`, `worker-opencode`, and `worker-pi` are not governed deployment ids and are not aliases. `worker-common` is the published public extension base with an empty declared runtime set, and end users may pull it anonymously or derive their own single-runtime or multi-runtime sandbox images from it. The repository deployment image declares the set `codex`, `pi`, `opencode`, and `deepseek`, and it is one final target built from `containers/workers/Dockerfile` over that base. Growth of the catalog remains a reviewed specification and catalog change. The generic shim's static registry contains four adapters, and the AEP selects one. Image contents confer no adapter authority. `test-env` is an internal sibling that pins the same Node digest and is not built `FROM worker-common`. `containers/images.json` contains the common base and the one deployment entry. This version starts from a new data root and does not read earlier-version data ([earlier-version data is not carried](legacy:docs/decisions/20260930-earlier_version_data_not_carried.md)). Deployment smoke and operator notes live under `containers/worker-runtimes/`; the leaf directories are removed.

The common base provides Node.js, immutable Python under `/opt`, npm, pnpm, uv, mise, Git, GitHub CLI, editors, build tools, search tools, and network diagnostics. Corepack and pnpm use committed integrity hashes. Python's pip seed is installed without builds from the hash-bound `containers/workers/python-tools.txt`; it is not resolved afresh by `uv venv --seed`. Its inherited OCI layout declares `/workspace` and `/sandbox` as data volumes, keeps `/openkit` as ephemeral control storage, and runs as numeric `1000:1000`. Installed tools do not imply network authority: copy-on-init AgentManifest templates owned by `legacy:docs/specs/20260703-agent_manifest_aep_resolution.md` declare exact GitHub, npm, and PyPI grants, and NanoCore derives the OpenShell policy from the immutable AEP. User-derived images may still be single-runtime or multi-runtime. The repository deployment image is the four-runtime image.

Product release identity and completion are owned by `legacy:docs/specs/20260829-release_management.md`; GHCR image policy is owned by `legacy:docs/specs/20260708-container_image_packaging.md`; and the common environment and policy layering are owned by `legacy:docs/specs/20260721-worker_execution_environment_images.md`.
