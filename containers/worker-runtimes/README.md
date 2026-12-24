# Worker Runtimes Image

This image adds Codex, Pi, OpenCode and DeepSeek to [`worker-common`](../workers/README.md). Its build is the target `worker-runtimes` in `../workers/Dockerfile`. `versions.json` has the exact versions; the image carries a copy at `/usr/local/lib/openkit/worker-runtimes-versions.json`. The configuration of an Agent selects the runtime. DeepSeek is in the image, but Core starts no Worker with it.

- **Codex** is a program of its publisher, checked against a digest for each platform.
- **OpenCode and DeepSeek** are installed from the lock file in `../workers/runtime-supply/`, without install scripts. One script of OpenCode, which links its program, runs later and without a network.
- **Pi** runs in [its own host process](../../packages/pi-runtime-host/README.md) with patched files. A Pi that somebody installs in the ordinary way does not replace it.

To change a version, change `versions.json`, the build arguments, the lock file or digest, and the adapter in `packages/worker-shim` together. A new version must be at least three days old, unless it fixes a named security problem.

```bash
scripts/docker/build-image.sh worker-runtimes
scripts/docker/smoke-image.sh worker-runtimes
```

The smoke test runs without a network as the user of a Worker. It checks the tools, the versions and the file permissions, opens and closes a session of Codex, Pi and OpenCode, and expects that DeepSeek is refused. It asks no model and does not show that a Worker works on a real Host.
