# Docker Commands

These scripts build, check and run the images in the catalog `containers/images.json`. This directory also holds the host helper that updates an installed App. [The App image cookbook](../../docs/cookbooks/docker-app.md) tells how to run the App image, [the test image cookbook](../../docs/cookbooks/docker-test-env.md) how to use the test image, and [the operations manual](../../skills/openkit-ops/references/nanocore-operations.en.md) how an operator updates a deployment. Run the scripts from the repository root.

## Images

| Command | What it does |
|---|---|
| `bash scripts/docker/build-image.sh <image> [tag]` | Builds an image of the catalog: `app`, `worker-common`, `worker-runtimes` or `test-env`. An unknown name fails. |
| `bash scripts/docker/smoke-image.sh <image> [tag]` | Runs the smoke command that is installed in the image. A Worker image runs without a network. |
| `bash scripts/docker/check-worker-seed.sh <image>` | Reads the content of every declared volume of a Worker image with the extractor of NanoHost, and never runs the image. The smoke of a Worker image includes it. |
| `node scripts/docker/test-image-tag.mjs` | Prints the tag of the test image, a digest of everything that goes into it. |

- Use your own tag when you only want to try something, so that you do not replace the image that others use.
- An App or Worker image names its source commit only when the checkout is clean or `OPENKIT_SOURCE_COMMIT` gives the commit. Otherwise the commit stays unknown. An image without a release tag has the version `0.0.0-local+<commit>`. `docker image inspect --format '{{json .Config.Labels}}' <tag>` shows both.
- The volume check needs Docker, Node, the Rust version of NanoHost, and root or `sudo` without a password, because it must keep the owners of the files. To check an image of another platform, set `DOCKER_DEFAULT_PLATFORM`.
- The smoke of `worker-common` also builds a small image on top of it, checks it, and removes it.

## App

| Command | What it does |
|---|---|
| `pnpm run app:run [--rebuild]` | Starts the App in server mode with the data in `~/nano-data` (`run-app.sh`). |
| `bash scripts/docker/app-persistence-smoke.sh` | Checks that a Workspace, the local User and the data directories survive a restart. |
| `bash scripts/docker/e2e-app.sh` | Runs the browser tests against the App image. |
| `OPENKIT_TEST_APP_IMAGE_RECOVERY=1 pnpm run test:app-image-admin-recovery` | Checks the recovery of an administrator in the App image. |

`run-app.sh` needs `BETTER_AUTH_SECRET` before it starts a container, and passes it on by name, so that the value is on no command line. Outside `OPENKIT_APP_SEED_ONLY=1`, it also requires `python3` to load the shared bounded Docker `json-file` log-retention options owned by `app-update-helper.py`. On a fresh Data Root it writes `config/boot.jsonc` with server mode and does not write `config/server.jsonc`. An earlier-release root that still has `config/server.jsonc` is refused unchanged before database admission or container replacement. A linked or non-directory `config` path is refused before any write.

## App Update Helper

`app-update-helper.py` is installed on the host of a deployment, outside the App. Core asks it for an update over SSH; [the App update module](../../apps/nanocore/src/app-update/README.md) is the caller. The operations manual describes its installation, its receipts and its refusals.

```bash
python3 -I -B scripts/docker/app-update-helper.test.py
```

This suite needs the pinned Node and pnpm on `PATH` and installed dependencies, because it builds the App API schemas and checks the answers of the helper with them. Docker is a stand-in here. Two other suites need a real Docker, and you start them yourself on a machine that you can throw away. They create their own images and containers.

```bash
OPENKIT_TEST_APP_UPDATE_ENV_HOST=1 python3 -I -B scripts/docker/app-update-helper.env-host.test.py
OPENKIT_APP_UPDATE_HELPER_LIVE=1 python3 -I -B scripts/docker/app-update-helper.live.test.py
```

The first checks which environment settings the new container gets. The second also needs systemd. It checks that an update goes on after its caller has left, that a second update is locked out, and that a failed update brings the old App back. None of the three proves an update with a published release.

`app-update-parent-receipt.fixture.json` is a receipt that an older helper wrote. The tests read it to prove that the current helper still reads such a receipt. Do not write it again with the current helper.
