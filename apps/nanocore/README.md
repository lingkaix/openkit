# NanoCore

[Goals](src/goals/README.md) links each Worker start to the exact results it used. A review names a delivery, not a Task Thread. Core derives the accepted cards and outstanding selected work when it offers a Goal for human acceptance and checks the same basis again at approval. A sender sees the state of each readable role mention through `GoalView.mentionDeliveries`. The Agent identity appears only when the sender may read the receiving Thread. A personal mention has no receipt.

[Goal delegation](src/goals/README.md) records the authority that the person used to grant it. An administrator can delegate work without joining the Workspace.

NanoCore is the Core server of OpenKit. It keeps every durable record, decides who may do what, runs the conversations and the Goals, sends work to Workers on a NanoHost, and serves the only public API. The Web app, the administrator CLI and outside agents are its clients.

[Architecture](../../docs/core/architecture.md) owns what Core is and promises. This guide tells you where the code is and how to run, test and change it.

## Boundaries

- [History](src/history/thread-timeline-items.ts) checks current Audit access and matches the Tool Item to its admission evidence before showing a Policy result.
- NanoCore decides; a client only displays and asks. A NanoHost and a Worker report facts, and NanoCore decides what they mean.
- A signed-in administrator can manage supply. [Identity](src/auth/README.md) explains when a Token needs the operations delegation.
- [MCP discovery](src/capability/README.md) lets an administrator inspect a tool list through a temporary connection. Discovery grants no right to run a tool. The [runtime](src/runtime/README.md) opens the credentials for both discovery and ordinary calls.
- The public schemas belong to [`@openkit/protocol`](../../packages/protocol/README.md) and [`@openkit/app-api-schemas`](../../packages/app-api-schemas/README.md), and the messages between Core and Workers to [`@openkit/worker-protocol`](../../packages/worker-protocol/README.md). NanoCore implements them and defines no shape of its own.
- NanoCore starts no container. [NanoHost](../nanohost/README.md) runs the Sandboxes, and the [Worker Shim](../../packages/worker-shim/README.md) runs inside them. [Hosts](src/hosts/README.md) delivers the stops that Execution records.
- The records of the Data Root are the source of truth. An index, a dashboard or a log is not.
- [Identity](src/auth/README.md) checks Token ownership and scope. A Channel binding covers the ordered ends and any agreed send limit, not usage. It neither substitutes for an agent's grant nor lets a program authenticate to the App API.
- [Desktop Channel pairs](src/channels/channel-desktop-pairs.ts) serialize changes, sends and collection for each pair. Both agents need their own current grants. A person can pause the pair even during archival and can clear only their own pause. To close with text still in an archived Workspace, reopen the Workspace first. A member collecting through `/mcp` reads only messages addressed to that agent. The [extension](../../packages/channels/README.md) keeps the delivery evidence; the Workspace holds the temporary text, excluded from backups.
- [Inbox discovery](src/channels/channel-inbox.ts) takes selected Workspace IDs from the confirmed Channel or all IDs from ordinary `workspace.list` admission. It invokes `attention.list` separately in each Workspace as the bound Token. Only the responsible person's question and approval identities reach the extension. The Token cannot answer either kind of request. The storage worker signals a pending Gate only after commit, independently of the operation that raised it. The signal carries no data and gives no right.
- Before releasing an inbox notice, the same port reads `attention.list` again and asks [History](src/history/gate.ts) for one generation-pinned read of the request, Thread audience and current authority. Core checks the live switch, Workspace refusal and Policy against those facts. Only a decision and an optional App link can leave Core.
- [Workspace updates](src/workspace/workspace-operations.ts) block Channels before saving a refusal. A new or repeated Channel choice loads the current saved Workspace settings, not the choice in the request. An older receipt cannot clear an unconfirmed refusal.
- [Channels](src/composition/channels.ts) connects the App management operations and `POST /api/channels/program` to one [extension worker](../../packages/channels/README.md). The program address checks a connection key before reading a frame. Core checks the holder and the `channel` switch again before handing out a reply. A client disconnect or the 29-second HTTP deadline cancels a waiting `next` on the worker's command queue before the next request can use that session.
- [Deployment backup](src/workspace/data-root-capture.ts) and [Workspace copies](src/storage/workspace-copy.ts) decide what belongs in a backup through [the backup set owner](src/storage/backup-set.ts), which excludes rebuildable directories, operational logs and earlier Workspace backups, exact SQLite `-shm` sidecars, the bootstrap token, and the Channel extension directory while keeping quarantine and ordinary data. [Verification and restore](src/workspace/data-root-backup.ts) refuse a backup that includes Channel extension files and filter excluded entries when restoring an earlier v1 backup. After a restore, a person must connect their program again.

The Gateway checks the exact model name against the configuration before checking permission and live supply. Conversation targets and Worker setup give every reader the same explanation. Only administrators see route details in Models and providers. When a provider refuses a request, throttles it or does not answer, Workers and internal Agents give the same advice for the same failure. If a configuration reload makes the selected provider unusable during a reply, the Gateway cancels the source and the failed Turn explains the model failure.

When an administrator saves a provider API key, [Vault](src/vault/README.md) checks that the provider still names the intended item. Removing a provider withdraws its stored key, if any, before removing the file.

NanoCore uses the supplied Provider and Agent templates to initialize a fresh Data Root. [Configuration](src/config/README.md) reads Boot before storage opens, then projects standing revisions from SQLite. The stopped-Server Policy command reads the same Boot mode.

Light App discovery and calls check the App and exported Action against current Policy. Worker calls use the admitted Agent and the people it represents. Search filters prohibited exports before applying the page limit and checks the page again before returning it. A Tool approval alone cannot satisfy a separate approval requirement on an App Action.

`src/generative-kernel/action-calls.ts` checks the original Action request before asking for consent or dispatching it. The [catalog](src/catalog/README.md) checks current restrictions when a binding or version changes. For a Server connector that needs a credential, the approval preview checks current Vault metadata without opening the value. The Gateway checks the selected version again at use. A caller who may describe and run the exact external Action can see a lapsed login in its description. Login state gives no permission and does not change the approval requirement. External writes share a Workspace request ID across MCP and connectors. If a repeat returns `recovery_required`, inspect the outside system. Changing the arguments does not clear an uncertain outcome.

After a lost connector reply, use `audit.workspace-list` without issuing the Action again. History joins visible Gate and Gateway records to the returned events. A Core success does not prove completion at the destination. `administration.connector-worker-check` uses the same selection and grant checks as Worker launch. It describes current setup, not the cause of an earlier failure.

[Policy](src/policy/README.md) reads each active revision in its owning database and checks the actual caller against the target of a configuration change. [Configuration](src/config/README.md) publishes a reviewed change and inspects the original request after a lost reply. Retrying a catalog command requires current authority even if the original change succeeded. The Boot snapshot does not supply Policy. Worker maintenance takes its authors from the admitted Server revision and refuses to act if the head changes while Core reads their current authority. Before administrator bootstrap completes in server mode, the stopped-server `openkit-operator bootstrap set-browser-origin` command sets or corrects `server.publicBaseUrl` on `server.runtime/default` through the standing Server apply path with a linked permission decision and system initialization Audit; after bootstrap completes, only authenticated administrator configuration changes apply.

[Policy restore](src/policy/policy-revision-sql.ts) compares the proposed removals with the active Server revision. When restore loses the evidence needed to enforce a use limit or recognize a repeated external write, the restore owner can remove only the affected allowances and write exceptions. A Workspace restore stops if the change would also affect another scope. The [storage contract](src/storage/policy-restore-narrowing.contract.test.ts) checks the predecessor, generation and system Audit across restart.

## How The Process Is Built

1. `src/index.ts` runs the start and the end of the process. [Bootstrap](src/bootstrap/README.md) has the order of the steps. Startup and reload use the same [configuration reader](src/config/README.md) for Gateway settings.
2. `src/composition/modules.ts` creates the owner modules. Each module says in one object what it offers: operations, readers, routes, and its steps for recovery, start and stop (`src/composition/core-module.ts`). `src/composition/compose.ts` joins them and refuses to start when two modules offer the same thing.
3. `src/app.ts` puts the entry around them: the readiness check, authentication, the browser origin rule, the routes of the modules and the JSON operations.
4. `src/storage-worker-entry.ts` joins the storage operations of all owners. The storage worker runs every SQLite read and write. File workers run the registered product file operations. After start, Main still writes local telemetry when it is on, and `work_artifact_submit` reads the captured file on Main before publication (`src/runtime/openkit-work-tools.ts`). See [Storage](src/storage/README.md).

For a fresh configuration write, the Storage Worker compares the reviewed revision, target generation and dependencies in the publishing transaction before it records the decision. See [configuration publication](src/config/README.md) for reads, validation and replay.

The [module map](../../docs/core/module-map.md) lists the modules, their responsibilities and where the code of each one starts. The [source guide](src/README.md) lists the directories.

Execution sends Worker image changes that need judgment to the [administration entry](src/administration/README.md). The [Server Policy](src/policy/README.md) controls which operations that entry can use.

For `knowledge.maintain`, see [Knowledge maintenance](src/knowledge/README.md#boundaries) for the handling of waiting Sources and missing Audit records.

## Interfaces

| Interface | Who uses it |
| --- | --- |
| `POST /api/app/operations/<operation id>` | Every product operation whose binding is `json`. `apps/nanocore/src/operation-json-routes.ts` skips any other binding, so `workspace.archive-download` is not on this path. The operation definitions are in the two schema packages. |
| `GET /api/app/workspaces/{workspaceId}/exports/{exportId}/archive` | The Workspace export archive (`workspace.archive-download`). `apps/nanocore/src/workspace/workspace-operations.ts` registers the route, checks admission and streams the archive. |
| `GET /api/openapi.json` | The generated description of the App API; [openapi](openapi/README.md) keeps a reviewed copy. The operations and their schemas are declared in [`packages/app-api-schemas`](../../packages/app-api-schemas/README.md). |
| `/api/auth/*` | Browser sign-in and sign-out in server mode |
| `GET /api/workspaces/<id>/threads/<id>/events` | The past and live events of one Turn (`turnId` is required) as server-sent events |
| `/.well-known/oauth-protected-resource`, its `/mcp` variant and `/.well-known/oauth-authorization-server` | Discovery for browser sign-in |
| `POST /api/oauth/register` and `POST /api/oauth/token` | Register a desktop client and exchange its authorization code |
| `POST /mcp` | Outside agents that a person connected with a Token |
| `/v1/models`, `/v1/chat/completions`, `/v1/responses` | The OpenAI-compatible [model Gateway](src/llm/README.md), also used by Workers, internal Agents and Thread titles |
| `/api/meta`, `/health` | Protocol version and process health, without authentication |

For a Worker, `turn.read` includes [child activity](src/history/turn-child-activity.ts) from the stored observations. The storage worker counts each helper once and sends only states and observation times to the reader. The list puts running and failed helpers first. A helper whose last known state was running becomes unknown when the Worker Turn ends.

Before claiming a Worker place, Core asks that Host to check the admitted archive digest. Only a definite miss can move an unpinned Turn to another Host. Acquisition and installed inspection still run on the selected Host.

For [image preparation](src/worker-environments/README.md), `turn.read` explains a Host interruption or refusal in both the error message and the displayed summary. An interruption keeps the original candidate available for recovery. If the person has signed out when Core checks a refusal, the Turn directs them to inspect the original preparation.

People and tools use one HTTP/1.1 listener. Configured NanoHosts share a separate HTTP/2 listener at `nanohost.bind`, and only that listener serves `/api/nanohost/transport/*` and the private routes of Workers. A reverse proxy must expose only the first one. At startup, NanoCore reads `config/boot.jsonc` and accepts the default `nanohost.identityId` and any `nanohost.additionalIdentityIds`, each with its own valid enrollment in this Data Root. Editing `config/boot.jsonc` reports `nanohost.transport` restart required in diagnostics without rebinding, admitting, or fencing live sessions until restart or an independent lifecycle event. Removing an identity cannot prove its machine has stopped.

Every App response carries the policy `script-src 'self'; object-src 'none'; base-uri 'self'`, so the built Web app must not need inline scripts.

For schedules in shared Threads, `src/runtime/automation-operations.ts` checks the starter's ordinary Turn rights and `src/runtime/automation-storage-ops.ts` checks who may change the definition. Run `pnpm --filter @openkit/nanocore exec vitest run src/contract/shared-schedules.test.ts` for the public operations, including Workspace restore.

When Core archives a Workspace, it asks each running Worker in that Workspace to end. If the archive cancels a Turn that is waiting for a Host, Core closes its attempt without waiting for a Host to connect. While the archive decision is pending, Core holds new instructions and starts. A refused archive lets eligible work continue. An interrupt alone cannot release the Sandbox. Before the archive finishes, [Vault](src/vault/README.md) records each proved Worker end. A release after an administrator fences the Host lets the archive finish with that end unknown.

For setup without a connected Host, the preparation deadline, the order of shared Sandbox joins and the server-wide limit on waiting Turns, see [Worker placement](src/runtime/README.md#where-a-worker-works). The [placement tests](src/contract/workspace-fairness-and-nonblocking-placement.test.ts) cover Turns that yield during preparation, scheduled work and progress in another Workspace.

`attention.list` asks for Worker recovery when a start or close exceeds its current limit, loses its runner, or leaves an unconfirmed outcome. The [runtime guide](src/runtime/README.md) describes how Core handles an interrupted Turn.

## Run Locally

From the repository root:

```bash
pnpm --filter @openkit/nanocore dev
```

This starts local mode on `127.0.0.1:3000`. Local mode has one implicit person, needs no sign-in, and accepts only a loopback address.

| Variable | Meaning |
| --- | --- |
| `OPENKIT_DATA_ROOT` | Where the records are kept. The default is `openkit-nanocore-data` in the temporary directory of the system, so set it to keep your data, for example to a directory below `temp/`. |
| `OPENKIT_CORE_MODE` | `local` (default) or `server` |
| `OPENKIT_BIND_HOST`, `PORT` | Address and port of the App listener |
| `BETTER_AUTH_SECRET` | Required in server mode, at least 32 characters |

Server mode adds accounts, sessions and Tokens:

```bash
BETTER_AUTH_SECRET="replace-with-at-least-32-random-characters" OPENKIT_CORE_MODE=server OPENKIT_DATA_ROOT="$PWD/temp/nanocore-data" pnpm --filter @openkit/nanocore dev
```

A new server writes a bootstrap Token for its operator, and `bootstrap.consume` creates the first owner with it. Open registration is off until `auth.signup.enabled` is set. The [configuration manual](../../skills/openkit-ops/references/nanocore-data-root-config.en.md) owns the files of the Data Root, and the [deployment modes manual](../../skills/openkit-ops/references/nanocore-deployment-modes.en.md) owns the modes and how a client connects.

Workers need a prepared NanoHost; follow [the NanoHost host recipe](../../docs/cookbooks/nanohost-real-use-host.md). Without one, NanoCore starts and serves everything except Worker Turns.

The `dev` and `start` scripts give Node a larger thread pool (`UV_THREADPOOL_SIZE`, current default 16) unless you set it. A direct `node` command uses the default of Node.

For one archived Workspace, [restore-report.ts](src/workspace/restore-report.ts) presents the same comparison and result to Web and the administrator command. [Workspace restore evidence](src/workspace/workspace-restore-evidence.ts) supplies verified facts, checks the choice under writer exclusion and identifies the exact attempt. The report uses the permitted Thread IDs of each inventory separately and withholds names and IDs if permission is unknown. It reports the Vault owner's decisions about saved content separately from the end of grants. It uses the activation evidence for historical access, not current membership. It compares historical content only when the source and kept original match the recorded digests for the exact attempt. It never substitutes the current Workspace for either side or opens a sealed original to list later files. If Core cannot read the contents of a known restore slot, the report says **Not known** and recommends inspection rather than finishing or abandoning the restore. The [operator guide](../../skills/openkit-ops/references/using-openkit.en.md) explains confirmation and inspection.

## Check A Change

Vitest copies the built Core and its worker bundles into a private directory. Each Core fixture supplies its own release identity. Coverage maps the copies back to the original TypeScript.

```bash
pnpm --filter @openkit/nanocore typecheck
pnpm --filter @openkit/nanocore lint
pnpm --filter @openkit/nanocore exec vitest run src/<path>
pnpm --filter @openkit/nanocore build
pnpm --filter @openkit/nanocore run test:e2e:smoke
pnpm --filter @openkit/nanocore run test:e2e
```

- `src/contract/` proves what a person, an agent or an operator can rely on, through the public operations of a started Core. Read the case that fits your change first. Other tests stand beside the code that they check. [Test support](src/test-support/README.md) has the shared fixtures.
- `e2e/` starts the built server as a process with a new Data Root and uses only its public interfaces. `test:e2e:smoke` is the quick part of it.
- After a change of a public operation or schema, run `openapi:generate` and `openapi:validate`; `openapi:check` also fails when the committed copy is old.
- `build` writes the commit into `dist/source-build-identity.json`. A build from a changed working tree has no known identity, and an operation that needs one refuses, for example a verifiable backup.

[Testing And Verification](../../docs/cookbooks/testing-and-verification.md) owns the levels of tests, where each one may run and the gates of a release.

### Main Thread Latency

The required latency job of CI runs `node scripts/ci-l0-l2.mjs --latency`, which measures how late a timer fires on the main thread of a started Core (`src/contract/main-loop-stays-free.test.ts`). It measures a notebook edit and export, a 250-page notebook update, a long Assistant conversation, many Tool calls, large Tool results, and ordinary requests under a large Policy separately. The Assistant uses a local model stub so that each request goes through capture without a provider account. The NanoCore main-loop budget is lateness `p99 <= 5 ms` and `p99.9 <= 10 ms`, where lateness is the measured timer gap minus the 1 ms scheduled timer interval. The job prints the raw numbers, the lateness against that budget and the longest callback in milliseconds for each load. It names any miss in plain words and fails only when it selects no case or the probe took no sample. Each miss is recorded as a finding that gets a repair row. An empty Node process on the same machine is printed beside the result and is not subtracted.

In a running server, `src/main-loop-observer.ts` logs callbacks and gaps that hold the main thread for more than 100 ms, with the operation that ran. Such a line shows what ran during the gap, not why it was slow. The log holds no arguments and no content.

### Gates With Real Runtimes And Providers

These gates use real accounts and are off by default. Without their variables they skip and name the first one that is missing; a skip is not a pass. Only `test:e2e:real-codex` fails instead when you turned it on and a prerequisite is missing. Run them on a host, not in the test image.

| Command | Turn on | Also needed |
| --- | --- | --- |
| `pnpm test:e2e:real-codex` | `OPENKIT_E2E_REAL_CODEX=1` | `codex` on `PATH`, and `OPENAI_API_KEY` or a completed `codex login` with `OPENKIT_E2E_REAL_CODEX_CREDENTIAL=1` |
| `pnpm test:e2e:real-provider` | `OPENKIT_L6_REAL_PROVIDER=1`, `OPENKIT_L6_ALLOW_PROVIDER_QUOTA=1` | A running NanoCore: `OPENKIT_L6_GATEWAY_BASE_URL`, `OPENKIT_L6_GATEWAY_PROVIDER_ID`, `OPENKIT_L6_GATEWAY_MODEL`, `OPENKIT_L6_GATEWAY_WORKSPACE_ID`, `OPENKIT_L6_EVIDENCE_DIR`; `OPENKIT_NANOCORE_TOKEN` for server mode. Optional: `OPENKIT_L6_FAKE_SECRET_MARKER`, a text that must not appear in the evidence |
| `pnpm test:e2e:real-subscription` | `OPENKIT_E2E_REAL_SUBSCRIPTION_LIFECYCLE=1`, `OPENKIT_E2E_ALLOW_PROVIDER_QUOTA=1` | `OPENKIT_E2E_CODEX_AUTH_PATH`, `OPENKIT_E2E_EVIDENCE_DIR`; it starts its own server. `test:e2e:real-subscription:preflight` checks the runner without an account. |
| `pnpm test:e2e:real-task-mode` | `OPENKIT_L6_TASK_REAL_WORKER=1`, `OPENKIT_L6_ALLOW_PROVIDER_QUOTA=1` | A running NanoCore with a NanoHost: `OPENKIT_L6_TASK_NANOCORE_URL`, `OPENKIT_L6_TASK_GIT_URL`, `OPENKIT_L6_TASK_GIT_COMMIT`, `OPENKIT_L6_TASK_WORKER_IMAGE_REF`, `OPENKIT_L6_TASK_PRODUCT_COMMIT`, `OPENKIT_L6_TASK_HOST_MANIFEST_DIGEST`, `OPENKIT_L6_EVIDENCE_DIR` |
| `node apps/nanocore/e2e/worker-responses-relay-real-provider-runner.mjs` | `OPENKIT_L6_WORKER_RESPONSES_RELAY=1`, `OPENKIT_L6_ALLOW_PROVIDER_QUOTA=1` | A running NanoCore with a NanoHost: `OPENKIT_L6_WORKER_RESPONSES_NANOCORE_URL`, `OPENKIT_L6_WORKER_RESPONSES_HOST_MANIFEST_DIGEST`, `OPENKIT_L6_WORKER_RESPONSES_CODEX_IMAGE_REF`, `OPENKIT_L6_WORKER_RESPONSES_OPENCODE_IMAGE_REF`, `OPENKIT_L6_EVIDENCE_DIR` |

For a server in server mode, the last two gates need both `OPENKIT_NANOCORE_TOKEN` and `OPENKIT_NANOCORE_SESSION_COOKIE`; for local mode set neither. The relay gate proves that a Worker reaches its model through Core. It does not prove calls of tools.

## Operate

After a whole-deployment restore, follow [Vault restore review](src/vault/README.md) before using provider credentials or showing a value. Reauthorize tools and connectors separately.

A stopped-server command takes the lock of the Data Root, so it refuses while NanoCore runs. The [operations manual](../../skills/openkit-ops/references/nanocore-operations.en.md) owns each procedure with its prerequisites.

| Task | Command from a checkout | In the App image |
| --- | --- | --- |
| Restore a backup of the whole Data Root | `pnpm --filter @openkit/nanocore run data-root:restore -- --backup-root <backup> --data-root <target>` | `openkit-restore` |
| Give a locked-out administrator access again | `pnpm --filter @openkit/nanocore run operator -- admin recovery-users --data-root <root>`, then `admin recover-access` | `openkit-operator` |

During whole-deployment restore, `openkit-restore` verifies the captured files and migration history. It brings private copies of earlier databases up to date before it compares access with the deployment being replaced. It does not migrate the original backup or the replaced deployment. A refusal names the affected owners when a required file is missing or its contents are invalid. If a read, copy or check fails, correct the reported problem and run the command again. For a newer record, configuration or Policy format, use the release of the deployment being replaced.

After restore or unarchive, a person can continue a conversation in the same Thread. The next authorized Turn [claims its chat Agent](src/storage/README.md) when it starts. Returning the Workspace to service starts no Worker by itself.

Telemetry is written as compressed multi-member `.jsonl.gz` files (readable with `zcat`) in the canonical `<Data Root>.telemetry/` sibling directory outside backed-up data, bounded per UTC day (`OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY`, current default `33554432` bytes or the total cap when smaller) and in total (`OPENKIT_TELEMETRY_LOCAL_MAX_BYTES`, current default `268435456` bytes). Lowering only the daily limit evicts no prior-day files; lowering the total limit evicts strictly earlier UTC days as needed while keeping intact files already written today until UTC midnight and blocking further admissions today once today's bytes reach the lowered limit. `OTEL_EXPORTER_OTLP_ENDPOINT` adds an external export, and `OTEL_SDK_DISABLED=true` turns both off without creating `.telemetry`. Telemetry never decides work, and a failure of it stops none.

The [Vault](src/vault/README.md) checks current session validity before releasing a credential. A session can end while the person still has authority to renew it. Vault checks each required field deadline and the session limit. Person and Worker Action approvals compare the grant, field and observed version of each credential.

The Vault keeps the creator and the first ending of a secret with its reference. The Vault stores the encrypted value with its reference. A Workspace backup keeps encrypted values. Restore preserves known withdrawals and ends every grant. Exports and moves omit values. Membership identity changes each time a person joins a Workspace. A personal Vault share names that membership and lives beside the User item. Each Workspace grant names one consent.

## Change NanoCore

1. Read the repository [AGENTS.md](../../AGENTS.md), the local [AGENTS.md](AGENTS.md), and the guide of the directory that you change.
2. Find the owner module in the [module map](../../docs/core/module-map.md), and the promise that you touch in [Core](../../docs/core/README.md).
3. A new operation starts with its definition in a schema package; then its owner module offers it, and its storage operation goes to a file in the directory of that owner, and `src/storage-worker-entry.ts` names the bundle of that file.
4. For a table or column change, append a [migration](drizzle/README.md) and check the [copy list of its owner](src/storage/README.md#copies-of-a-workspace).

A Goal work wake takes waiting reports and mentions from the shared agent delivery queue. The first model reply confirms the batch for that Turn. A measurement alone starts no work Turn. A linked conversation answers a person separately and never takes that batch.
