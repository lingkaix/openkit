# Agent Templates

A new Data Root creates `config/agents/` and uses these files to initialize Server Agent revisions in Core SQLite. `apps/nanocore/src/config/fresh-core-defaults.ts` loads the templates, and `apps/nanocore/src/storage/boot-preparation.ts` writes the revisions. A later change here never changes a Data Root that already has Server configuration revisions. Editing files under `config/agents/` does not change the active Agents.

| File | Runtime |
| --- | --- |
| `codex.agent.jsonc` | Codex |
| `pi.agent.jsonc` | Pi |
| `opencode-server.agent.jsonc` | OpenCode |
| `deepseek.agent.jsonc` | DeepSeek, disabled: the runtime reports a completed and a stopped Turn in the same way |

All of them use the release Worker image digest when started from a release build (or `openkit/worker-runtimes:dev` in a source build), prefer the logical model `core` and allow all configured models. Each file declares the programs of the image and five network grants for development: read Git and the API of GitHub, read the npm registry, and read the index and the files of PyPI. Only the npm grant sets `allowEncodedSlash`, because the path of a scoped package needs it. A template holds no credential.

The enabled templates use the [native versions admitted by Core](../../../../../packages/worker-protocol/src/worker-contract.ts). A ready template does not prove that the image, the Host or a provider key exists. [The image guide](../../../../../containers/worker-runtimes/README.md) tells how to build the image.

Run `pnpm --filter @openkit/nanocore exec vitest run src/docker src/config/shipped-templates.test.ts` after a change.
