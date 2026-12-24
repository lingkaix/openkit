# Test Image

CI runs the ordinary checks of the repository in this image. A developer runs them on the own machine and needs no Docker; `OPENKIT_TEST_USE_IMAGE=1` runs one in the image as a second opinion. It never repairs a failure on the machine: both results count. [The cookbook](../../docs/cookbooks/docker-test-env.md) tells how to build and use the image.

## Rules for its contents

- It has what the checks run and nothing else; `smoke.sh` checks the complete list. That includes Node, pnpm, Git, Python, Rust with C build tools, Chromium, the workflow linters, the clients of Docker, AWS, Kubernetes and SSH, and the Japanese dictionary of the search program.
- It has no agent and no Docker daemon. A check that starts containers or a real agent runs on the host (`scripts/test-env.sh host`).
- It uses the same Node digest as `worker-common` but is not built from it. Change both together.
- Every download is checked against a committed digest.
- Its tag is a digest of everything that goes into it (`scripts/docker/test-image-tag.mjs`). An image that does not match the current tree refuses to run a check.

```bash
scripts/docker/build-image.sh test-env
scripts/docker/smoke-image.sh test-env
```
