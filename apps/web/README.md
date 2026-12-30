# Web app

`@openkit/web` is the OpenKit browser app: a React single-page app over NanoCore and its App API. It shows Workspaces, conversations, work, review and administration. NanoCore decides everything; the app displays facts and submits requests.

Read [`AGENTS.md`](./AGENTS.md) for the rules under this path and [`DESIGN.md`](../../DESIGN.md) for layout, visual language, components, system states, accessibility and which surfaces are published. What Workspaces, Threads, Turns, Items and work mean is in [Core](../../docs/core/README.md).

In Vault, My secrets manages personal items, Workspace shares, and withdrawal. A confirmed Show value opens the fields only in the current dialog. Vault administration shows lock state and diagnostics. `ServerVaultSecretsPanel.tsx` pins the version chosen for replacement and asks about each verified connection separately. If the selected secret disappears or its version changes during review, the page clears the input and blocks the save. `server-secret-connections.ts` matches grant IDs to a consistent catalog listing and inspection. After replacement, unseen or unbound permissions are identified only by the IDs the Server returns. Portability shows the new item and the original unbound reference after a value is entered. Vault references and use history identify the owner and item without naming a storage backend.

## Boundaries

- The [Thread Policy badge](src/screens/chat/timeline/tb7.tsx) links to a decision only when Core returns its ID. A routine allow appears as text.
- The app reaches the server only through [`@openkit/core-client`](../../packages/core-client/README.md). Request and response shapes come from [`@openkit/app-api-schemas`](../../packages/app-api-schemas/README.md). `src/app/core-client.tsx` wires both.
- Every package that the app imports must run in a browser, through all of its transitive imports. `test/browser-package-boundary.test.ts` rejects Node modules and Node globals. The root entry of `@openkit/config-schema` uses Node modules, so no package on that path may import it.
- Server state lives in TanStack Query. Zustand holds UI state only, such as the selected Workspace and the theme. The appearance store restores mode and style independently.
- The app never infers authority. It hides or disables a control for clarity, and the server checks every request again. When a command is refused with 401 or 403, the affected cached values are cleared and read again (`src/app/core-client-observed-denial.test.tsx`).
- Data of one account or one Workspace never appears after a switch. A new query key names its owner, and a new cache joins the account transition.
- Secret input stays in component state until it is sent. It never enters a query cache, a mutation cache, browser storage or a URL.
- An unknown result of a command is shown as unknown. A retry repeats the same request identity; the app never repeats a command on its own to refresh a view.

The Thread feed shows who a Goal entry addresses, using “To you” for the current viewer. This label makes no claim about delivery or reading.

Goal Mode sends back the exact delivery selected from the producing Task Turn in `goal.read`. If the delivery changes while the person writes, the board keeps the draft and asks the person to check the new result. The board opens at the Goal, explains what blocks each card and moves focus to a completion the person accepts. Refreshing shows the latest state while an unconfirmed change stays open until the same request settles or the person leaves it.

Chat displays the reason from `conversation.targets`. Models and providers displays `gateway.modelNotice` from `diagnostics.app` and the status Core reports for each route. The transcription editor opens an empty list when the file omits transcription. If a transcription setting lacks a route list, the editor reports invalid source and withholds Save.

## Source map

```
src/
  main.tsx, App.tsx   entry and providers
  app/                shell, sidebar, routes, theme, Core Client wiring
  screens/            product screens, one directory for each area, each with its data hooks and tests
  primitives/         shared components over React Aria Components
  generative/         the A2UI component catalog for generative Items
  pwa/                the service worker of the static shell and the update prompt
  styles/             design tokens and the Tailwind theme
  test/               Vitest setup and guard tests for tokens, scale and surfaces
public/               files served as they are, with the generated brand kit
scripts/              generators for the brand kit and the design tokens
test/                 checks that run in Node: package boundary, file digests, token drift
e2e/                  Playwright specs over an isolated NanoCore and Vite stack
focused-growth/       one Playwright check of timeline scrolling, with its own configuration
```

`src/screens/automations/` shows the author, the person a schedule runs for, and that changing who a schedule runs for does not alter a run already started. When a refresh hides the Thread, the timing editor remains available and the row closes its history.

`src/screens/workspace/FirstRunScreen.tsx` shows the Workspace creation link and adds server setup steps only for a current administrator. The connection check confirms OpenKit is reachable, not that a Worker can run.

`src/screens/settings/WorkspaceRestoreScreen.tsx` lets a deployment administrator choose a Workspace or enter its ID if it is missing from the list. The page displays NanoCore's comparison and result, cancels by default, and repeats the same confirmed request after a lost reply. It shows the saved secrets paragraph under **Kept** when NanoCore supplies it, separately from permissions to use those secrets. If inspection fails or the damage changes before replacement, **Try again** repeats the comparison without carrying over consent. Run `pnpm --filter @openkit/web exec vitest run src/screens/settings/WorkspaceRestoreScreen.test.tsx src/screens/settings/workspace-restore.test.tsx` to check the flow and the administrator command.

`src/screens/workspace/KnowledgeScreen.tsx` starts a new [Knowledge browser](../../packages/knowledge-ui/README.md) when the Workspace changes. Within a Workspace, `knowledge-client.ts` keeps the loaded pages at one notebook revision. A save or a revision change during pagination refreshes the loaded range so reopening a page shows its current text and version.

## Add or change something

- The standalone `/oauth/authorize` page in `src/screens/account/McpAuthorization.tsx` keeps the request across sign-in. The signed approval and return code stay outside the query cache.
- A screen: add it to `src/app/surfaces.ts`, which drives the routes and the sidebar. Only tier `A` surfaces are published.
- An App API operation for ordinary users: add its entry to `src/app/operation-dispositions.ts`. The test beside it fails when an operation has no entry.
- A component: extend `src/primitives/`. The gallery in Settings, Appearance shows every primitive and reads no server data, so it is the place to check a design change. `Switch` keeps its hidden input inside the label so focus scrolls the frame, not the document.
- Models and providers: `src/screens/settings/AiInterfaceScreen.tsx` keeps save feedback and non-secret drafts while it checks the current inventory. Creating a new key-backed provider sends its masked initial API key once via `config.apply` (`initialProviderApiKey`) without writing the key into configuration text; creating a local or subscription provider optionally bundles a Gateway model route through `config.bundle-apply`. `GatewayConfiguration.tsx` replaces keys only at the current Vault reference (`vault.provider-api-key-set`) so a failed save leaves the existing key working, clears submitted keys without displaying them, requires reloading after a changed reference, reports removed references without mutating the provider, passes `expectedProviderKey` from `config.read` to `config.apply` on removal, distinguishes settings conflicts, concurrent key writes, Vault failures, and `externalErasure` (`confirmed`, `failed`, `unknown`), and renders `ActivationNotices` for server-reported activation horizons and extension warnings.
- My channels: `src/screens/settings/MyChannelsScreen.tsx`, `MyChannelsPairs.tsx`, `MyChannelsDialogs.tsx`, `my-channels-model.ts`, and `my-channels-session.ts` show program channels, pending two-party desktop-agent pair proposals, and confirmed desktop pairs in one list. Pairs require a person-typed send limit with no preset, lead members without a connected agent to Credentials (`/settings/access-tokens`), treat unknown command outcomes without automatic retry, and prove the full flow against Core in `e2e/channel-desktop-pair.spec.ts`. An open pair dialog preselects the first eligible desktop agent when it arrives alone. If a selected agent becomes unavailable, the person must choose a replacement.
- A color or a size: use the semantic roles in `src/styles/tokens.css`. `pnpm --filter @openkit/web tokens:generate` writes `src/styles/spectrum.generated.css` from the pinned Spectrum package.
- The logo or an icon file: `pnpm --filter @openkit/web brand:generate` writes `public/brand/` and the favicons. Do not edit generated files by hand.
- The list of work before a cancel, an archive or a deletion: `src/screens/chat/CascadeImpactList.tsx` shows it for a Thread (`ThreadScreen.tsx`), a Goal and a card (`../goal/GoalScreen.tsx`) and a Workspace (`../settings/GeneralSettingsScreen.tsx`). Core decides what is on the list; see the [runtime guide](../nanocore/src/runtime/README.md). `src/screens/chat/cascade-confirm.test.tsx` decides the list and the dialog of a Goal, and `e2e/cascade-confirmation.spec.ts` shows it with a running Core. Before and after Workspace deletion, `src/screens/settings/GeneralSettingsScreen.tsx` also discloses remaining backups (`remainingBackupIds`), encrypted saved-secret retention in earlier and deployment backups, and server-administrator removal rights (`src/screens/settings/workspace-lifecycle.test.tsx`).
- The notice that a run failed or completed: Core sends the outcomes that concern the person; see the [runtime guide](../nanocore/src/runtime/README.md). In `src/screens/chat/timeline/`, `TimelineToasts.tsx` opens the stream, closes it while the tab is hidden and keeps the position; `toast-policy.ts` decides whether a notice appears; `toast-broadcast.ts` lets only one tab show it. A closing attempt stays in Needs you without announcing a failed run. Unknown acceptance can trigger a separate recovery notice without suppressing the Turn outcome. `src/app/notification-prefs.ts` holds the choice to see completed runs. In the same directory, `turn-outcome-toasts.test.tsx` decides the stream and the tabs, `toast-policy.test.ts` the policy, and `attn-web.behavior.test.tsx` and `attention-toasts.test.tsx` the notices that come from the attention list. `e2e/turn-outcome-toasts.spec.ts` shows a notice with a running Core.
- The conversation: `src/screens/chat/ThreadScreen.tsx` places the Timeline and `src/primitives/Composer.tsx`. `ThreadStream.tsx` loads the history in windows. `timeline/RunEntry.tsx` places the step disclosure after the request and keeps progress notes in order. `assistant-handoff.tsx` shows the receiving Task only after Core confirms the link. `timeline/decision-sheet.tsx` shares approval controls between the conversation and the phone sheet. Check reading order and keyboard access in `e2e/p6-accept.spec.ts`, scroll position in `e2e/timeline-window.spec.ts`, and phone layout during read receipt updates in `e2e/timeline-shift.spec.ts`.
- Worker image preparation: `src/screens/settings/AdministrationScreen.tsx` reads the preparation Turn from the receipt or, after a reload, from the authored Artifact’s origin. It shows the Turn’s error summary and offers **Prepare again** with a new request ID only after that Turn ends without a result. **Recover result** only checks the original authored candidate and never starts a new build. Preparation and recovery wait while a request runs in the same private conversation.
- Outside systems: `src/screens/settings/OutsideSystemsScreen.tsx` and `src/screens/settings/outside-systems-model.ts` check proposed `http-openapi` definitions with `action.connector-check` without external contact, present Core's compiled view writes-first with author text explicitly marked unverified, block held or stale proposals, select explicit `People and their agents` / `Workers` audiences (even without a secret) and run activation step by step (stage, secret, separate per-audience grants, select). Inspection shows current settings, not who saved them. Only a command result advances the review. After a lost reply the administrator can stop or, where supported, send the same request again. Reopening starts a fresh review. Creating a permission pins the reviewed Server Vault secret version. The checked permission names the Vault field, not the HTTP header. A replacement permission requires selection with that permission. The read check generates and displays a fresh request ID before sending, links pending `approval_required` reads to the decision Thread, shows a proved login stop as a refusal, marks partial replies incomplete, keeps lost replies unknown without retry, and uses the address from the installed connection matching the search result's version and binding revision. `src/screens/settings/agent-connectors.ts` and `ConfigurationScreen.tsx` preserve unmarked `connectors` lists on ordinary Base Agent edits and write `connectors` plus `openkit.agent-connectors.v1` only on explicit confirmation. `src/screens/chat/approval-effect.ts` projects live and typed outside-system approval details (failing closed on malformed previews), and `src/screens/settings/data.ts` + `AuditRows.tsx` whitelist Workspace-only `audit.workspace-list` `actionLinks` separately from Server events. `OutsideSystemsScreen.races.test.tsx` checks pending reviews, file uploads, audience grants, and late `action.search` and `action.read` replies. `SharedMcpScreen.tsx`, `SharedMcpPanel.tsx`, `CatalogScreen.tsx`, `WorkspaceMcpRules.tsx`, and `AgentsScreen.tsx` present configured MCP tools without calling them allowed or rendering retired `stdio` settings.
- User-visible text: `src/app/ui-copy.test.ts` lists the words that ordinary screens do not use.
- First-run help in `src/screens/workspace/FirstRunScreen.tsx` directs administrators to Settings → Configuration to choose the default Worker in Server settings.
- Configuration edits: `src/screens/settings/config-draft.tsx` owns Web configuration reads, validation, and atomic apply/bundle-apply over `config.list`, `config.read`, `config.validate`, `config.apply`, and `config.bundle-apply` in Configuration (`ConfigurationScreen.tsx`), Models and providers (`AiInterfaceScreen.tsx`, `GatewayConfiguration.tsx`), and Administration (`AdministrationScreen.tsx`), while `ConfigurationScreen.tsx` retains on-demand `runtime.schemas` discovery for standing kinds. Settings that have their own page or operations (`policy`, `subscription`, `local-ai`, `supply.catalog`, `user.preferences`) are listed in Configuration with a link to that page rather than a raw text editor. The draft keeps its source and complete read set. A bundle confirmation uses the exact member sets and review digest from its preview. Subscription edits keep the account shown when the edit began. If the server reports a revision conflict, **Try again** refreshes the account for a new decision. A newer read shows a separate preview before **Discard edits and use latest**. After an uncertain save, **Check settings** reads without writing. The title picker edits the authored choice; the active model is shown separately. Edit hidden metadata or route values in Configuration. Changing a routing strategy or automatic failover leaves hidden route values intact.
- The service worker: it caches build assets only. It never answers API or stream requests, and it does not activate an update over an unsent draft (`src/pwa/`).

## Commands

- `pnpm --filter @openkit/web dev` starts Vite and sends `/api`, `/mcp` and OAuth discovery to `VITE_CORE_BASE_URL`, or to `http://localhost:3000` when it is not set. Start NanoCore first with `pnpm --filter @openkit/nanocore dev`.
- `pnpm --filter @openkit/web build`
- `pnpm --filter @openkit/web typecheck`
- `pnpm --filter @openkit/web lint`
- `pnpm --filter @openkit/web test` runs the whole unit suite. To run one file, use `pnpm --filter @openkit/web exec vitest run src/primitives/primitives.test.tsx`.
- `pnpm -w test:e2e:web` builds NanoCore and the app and runs the browser suite.
- `pnpm --filter @openkit/web e2e` runs the browser suite against an existing NanoCore build. For one spec, use `pnpm --filter @openkit/web exec playwright test e2e/shell-smoke.spec.ts`.
- `pnpm --filter @openkit/web e2e:staging` checks an App image that already runs; [`scripts/docker/e2e-app.sh`](../../scripts/docker/README.md) calls it.

Build the packages in the workspace before the unit tests, because the app imports their built output.

## Browser tests

`e2e/_lib/servers.ts` starts one isolated NanoCore and one Vite server on free ports with a temporary data root, and removes them after the spec. It refuses a NanoCore build from another commit. Set `OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE` to use an existing `retrieval-kernel` executable, and `OPENKIT_RETRIEVAL_KERNEL_NO_BUILD=1` to fail instead of building one. Traces and screenshots of failures are in `test-results/`.

Specs that need a Worker use a simulator, and specs that need an Assistant reply use a loopback model provider. They prove the app and NanoCore together. They do not prove NanoHost, a real Worker or a real model provider.
