# Worker Base Image

`Dockerfile` builds the public base `worker-common` and, on top of it, [`worker-runtimes`](../worker-runtimes/README.md). The base has the [Worker shim](../../packages/worker-shim/README.md), Node, Python, mise, Git, the GitHub command line, build and search tools and editors. It has no agent, no credential and no network rule.

## Directories

| Path | Use |
| --- | --- |
| `/workspace` | The files that the Worker works on. Kept. |
| `/sandbox` | The home directory. Kept. |
| `/openkit/threads` | The native files of each agent and the record of each Turn. Kept. |
| `/openkit/sessions` | The inputs and outputs of one session. Not kept. |
| `/tmp/openkit-bootstrap` | Temporary files. |

The kept paths are volumes. They get their first content from the image once; a newer image never changes a volume that exists. The build leaves no cache in them. Threads that share a Sandbox can read each other's files: the directories prevent an accident and are no protection.

## Programs of OpenKit

- `openkit-worker-shim` starts the shim with a cleaned environment. It takes no arguments and no credential.
- `openkit-file-effect` is the only way in which a NanoHost puts files into a Sandbox or gets them out. It accepts fixed places and sizes, follows no link, never replaces an input and checks the digest. Run `node --test containers/workers/openkit-file-effect.test.mjs` on Linux.

Both belong to root and cannot be changed by the Worker.

## Build your own image

Start from `worker-common`, or from `worker-runtimes` to keep the agents. Change to `USER root` to install, and back to `USER 1000:1000` at the end. Keep the volumes, the working directory and the program that starts the shim. Install tools outside the kept paths.

You can add the native configuration of an agent, for example its Skills, in the place where that agent looks for it. It counts for a new home directory; an existing one keeps its own. It cannot replace what OpenKit sets: the model, the managed MCP servers, the credentials and the conversation. It also gives no access to a network. Check with a real start that the agent reads it.

Prepare a new image through the [Worker environment operations](../../apps/nanocore/src/worker-environments/README.md) before an Agent uses it.

## Verification

```bash
scripts/docker/build-image.sh worker-common
scripts/docker/smoke-image.sh worker-common
```

The smoke test also puts the content of each volume through the code of the NanoHost, and builds a small image on top of the base.
