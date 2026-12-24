# Container Images

Each image of OpenKit is defined here. `images.json` is the list; the local scripts and the release workflow read it.

| Image | Purpose | Guide |
| --- | --- | --- |
| `app` | The server: NanoCore, the Web app and Caddy. | [app](app/README.md) |
| `worker-common` | The public base for the image of a Worker, without any agent. | [workers](workers/README.md) |
| `worker-runtimes` | `worker-common` with Codex, Pi, OpenCode and DeepSeek. The shipped Agents use it. | [worker-runtimes](worker-runtimes/README.md) |
| `test-env` | The environment in which CI runs the checks. It is never released. | [test-env](test-env/README.md) |

Build an image with `scripts/docker/build-image.sh <image>` and check it with `scripts/docker/smoke-image.sh <image>`; [the script guide](../scripts/docker/README.md) has the details.

What an image contains gives no permission. Which agent runs, which addresses it reaches and which secrets it gets come from the configuration of the Agent and from Policy. [Sandbox](../docs/core/sandbox.md) has the promises, and [the toolchain guide](../docs/toolchain.md) the rules for versions.
