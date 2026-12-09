# @openkit/web

The OpenKit Web UI is a React SPA that projects stable NanoCore / App API contracts as a supervisor's workbench. This is the rebuilt app; the previous SolidJS + daisyUI implementation is retired and is not a current reference tree.

This guide owns the package's local purpose, boundaries, commands, and workflow.

## Boundaries

Thread, Turn, Item and CapabilityCall share the explicit Workspace-or-Server owner defined by [Protocol](../../docs/core/protocol.md#thread-semantics). Workspace UI queries, caches, navigation and predicates use an explicit Workspace owner; Server work supplies no Workspace selector. Operation `workspaceId` parameters remain addressing inputs.

Knowledge Proposal rows read the saved candidate through the Core Client before acceptance. The preview fixes the Proposal digest and base/candidate revisions. Each changed page is read in bounded parts and marked inspected; a summary or partial diff cannot enable acceptance. Current read failures hide preview bytes. Rejection and deferral retain their existing independent actions. Proposal preview state is keyed by the Workspace and exact candidate identity.

The Web UI is a product surface over NanoCore and App API contracts, and it consumes the server only through the composed `@openkit/core-client` sub-clients. Its shared schema and client imports must remain browser-safe through every transitive package export; the complete `@openkit/config-schema` root includes Node-only modules and cannot enter this graph.

`CoreClientProvider` stays inside `QueryClientProvider`. A 401 or 403 thrown by a mutating operation, including the binary file-client form of a canonical operation, marks observed owners on that operation's declared affected scope as unverified, clears their cached values, and verifies them again through the observed-state owner; HTTP 401 is session-wide. Scope metadata stays in TanStack Query metadata, no command input is retained, and reads use their existing explicit retry rather than replaying the command.

[`legacy:docs/specs/20260628-web_product_surface_projection.md`](legacy:docs/specs/20260628-web_product_surface_projection.md) owns that posture, ordinary-user inclusion and dispositions, and the current implementation projection. The callable `administration.attempt-abandon` operation has a roadmap disposition under #954; it has no published Web control. [`legacy:docs/specs/20260710-web_ui_rebuild_stack.md`](legacy:docs/specs/20260710-web_ui_rebuild_stack.md) owns the implementation stack, the token bridge, the separation of server state and UI state, and the shared Composer component boundary.

[`DESIGN.md`](../../DESIGN.md) owns:

- information architecture
- the Spectrum 2 light and dark color schemes (System, Light or Dark)
- component grammar
- responsive behavior
- accessibility
- the weak-interaction model

[`legacy:docs/specs/20260831-unified_conversation_composer.md`](legacy:docs/specs/20260831-unified_conversation_composer.md) owns the shared Composer interaction contract. Local agent execution rules are in [`AGENTS.md`](./AGENTS.md).

The Behavior owners section names the owning section for screen behavior that lives in an accepted specification or in `DESIGN.md`. Implementation notes hold behavior those sections do not state.

## Stack

[`legacy:docs/specs/20260710-web_ui_rebuild_stack.md`](legacy:docs/specs/20260710-web_ui_rebuild_stack.md) (Decision) owns the rebuilt stack:

- React on Vite
- Zustand for UI state
- TanStack Query for server state over `@openkit/core-client`
- React Router
- Tailwind CSS v4
- React Aria Components
- Adobe Spectrum as the token source
- A2UI for generative UI
- Iconify with Remix Icon

The package was scaffolded with the official `create-vite` `react-ts` template.

Biome lints and formats this package with the repo-wide config. Vitest and Testing Library run the unit tests. Playwright runs the end-to-end tests.

Scanner-only JSONC highlighting and the assistant-report Markdown parser are under Implementation notes, Package checks and code placement.

[`legacy:docs/specs/20260710-web_ui_rebuild_stack.md`](legacy:docs/specs/20260710-web_ui_rebuild_stack.md) (Current Implementation Projection and Stack-Conformance Backlog) owns the pinned A2UI packages and the token bridge. Spectrum values come from the pinned `@adobe/spectrum-tokens` package through the generated `src/styles/spectrum.generated.css` (`pnpm tokens:generate`); never edit that file by hand. `src/styles/tokens.css` maps the generated values to semantic roles, and `test/spectrum-tokens.test.ts` fails when the generated file drifts from the package.

## Brand

[`DESIGN.md`](../../DESIGN.md) §8.2 owns the logo. The shipped kit lives in `public/brand/` (square marks, wordmarks, the loading loader, and the standby mark), with `public/favicon.svg`, `public/favicon.ico`, and `public/apple-touch-icon.png` beside it. `scripts/generate-brand.mjs` is the only writer: it ports the golden geometry and motion, embeds Nunito SemiBold outlines for the letters from `scripts/nunito-semibold-penkit.json`, and rasters PNG and ICO through the Playwright Chromium already used by this package. Regenerate with:

```bash
pnpm --filter @openkit/web brand:generate
```

Do not hand-edit the generated SVG, PNG, or ICO files.

The selected-Workspace Catalog mounts LightAppDefinitions for definition JSON/history import and export, immutable version inspection, default and pin selection, explicit native app creation and activation, and confirmed local snapshot restoration. It uses definition-derived Core Client operations; query state is a projection and each mutation is an explicit user action without automatic retry. The focused source suite is src/screens/workspace/LightAppDefinitions.test.tsx, and e2e/light-app-catalog.spec.ts proves the actual isolated browser-to-native recovery journey.

## Commands

```bash
pnpm --filter @openkit/web dev         # Vite dev server (proxies /api → VITE_CORE_BASE_URL or :3000)
pnpm --filter @openkit/web build       # tsc -b && vite build
pnpm --filter @openkit/web test        # vitest run
pnpm --filter @openkit/web typecheck   # tsc -b
pnpm --filter @openkit/web lint        # biome check .
pnpm --filter @openkit/web e2e         # L4 Playwright smoke (isolated NanoCore + Vite)
```

For single-file focused evidence, invoke the installed Vitest entry point directly:

```bash
pnpm --filter @openkit/web exec vitest run src/primitives/primitives.test.tsx
```

Use the settings test file as the focused package check for the Vault surface:

```bash
pnpm --filter @openkit/web exec vitest run src/screens/settings/settings.test.tsx
```

This command provides focused package evidence for the Vault assertions; it does not replace the required independent strict-risk review and verification.

The built-package regression in `test/browser-package-boundary.test.ts` follows the browser-resolved import graph of the shipped App API schema, Core Client, and protocol entries. Build `packages/*` before running it; it rejects Node built-ins and Node globals, including delayed schema refinements. This check does not require a live NanoCore or a browser process.

The package `test` command remains the full-suite command. Adding `-- <file>` to it has been observed to run the full suite, so do not use that form as focused evidence.

`e2e` expects a built NanoCore (`pnpm --filter @openkit/nanocore build`). Specs start an isolated stack on dynamic ports via `e2e/_lib/servers.ts` and set `VITE_CORE_BASE_URL` so the SPA talks to that Core. Core and Web readiness require the current child's post-bind listener announcement and a successful HTTP response; child exit or the 30-second probe deadline aborts pending requests. The same checks apply to Core restart and server mode. Run `pnpm --filter @openkit/web exec playwright test e2e/_lib/servers.spec.ts` for focused harness checks. Run the self-contained root gate with `pnpm -w test:e2e:web`; it builds NanoCore before invoking the Web `e2e` command. Playwright retains traces and failure screenshots under `test-results/`; browser console and network events are inside those traces.

The isolated stack records cleanup-root device and inode identities and preserves caller replacements, including symlinks. `e2e/harness-process-cleanup.spec.ts` checks root replacement and runner cancellation; its process observer includes children spawned by every fixture thread without reading sibling arguments. The nested cancellation runner keeps its `outputDir` inside its disposable fixture root so Playwright cannot remove the outer runner's artifacts. The cancellation test checks that an outer artifact survives.

Run `pnpm --filter @openkit/web exec playwright test e2e/names-routes-search.spec.ts` for the redirect and Search smoke. Search result checks first wait for the visible loading state to end because cross-Workspace results require an asynchronous server read; keyboard and result assertions remain separate from that wait.

The local simulator fixture seeds only the current native RuntimeTarget readiness evidence after Core startup; retired scheduler baseline and capacity rows are not fixture prerequisites. Scheduler fixtures use the current FIFO admission schema and its closed denial reasons.

Local Web specs that require an Assistant reply pass `withAssistant: true` to `startIsolatedWebStack`. The fixture confirms the context Policy as the local owner and serves a deterministic reply through a loopback Provider.

The Material handoff self-check retains the digest from its bounded `turn.read` delivery-proof wait for the immutable package checks. A later unguarded read is not a stable completion signal: the strict live projection can return null while a proof owner is busy.

Run alongside NanoCore for the product loop:

```bash
pnpm --filter @openkit/nanocore dev   # start the core first
pnpm --filter @openkit/web dev        # then the SPA
```

What the isolated simulator stack and the viewport self-checks prove is under Implementation notes, Package checks.

## Structure

```
src/
  main.tsx      app entry
  app/          shell, routes, providers, flags, theme store, and Core Client wiring
  screens/      product screens, one directory per product area
  generative/   A2UI component catalog for generative Chat Items
  primitives/   React Aria and Spectrum-tokened primitives
  styles/       design tokens and Tailwind theme mapping
  test/         Vitest setup and token parity test
public/         static files served as-is: favicons and the generated brand kit
scripts/        brand generator and its Nunito glyph outline data
test/           Node-environment checks of browser-reachable built packages and Artifact file digests
e2e/            L4 Playwright smoke and isolated stack helpers
```

## Status

[`legacy:docs/specs/20260628-web_product_surface_projection.md`](legacy:docs/specs/20260628-web_product_surface_projection.md) (Current Implementation Projection) and [`legacy:docs/specs/20260710-web_ui_rebuild_stack.md`](legacy:docs/specs/20260710-web_ui_rebuild_stack.md) (Current Implementation Projection) own the current package status. [`DESIGN.md`](../../DESIGN.md) (§11 and §9.14) owns publication tiers and the rule that the Claude Design board inventory is a non-exhaustive visual reference. [`legacy:docs/specs/20260628-web_product_surface_projection.md`](legacy:docs/specs/20260628-web_product_surface_projection.md) (Current Implementation Projection) owns member administration, invitations, self-leave, and their pending real-use proof. Status sentences those projections do not state are under Implementation notes, Status inventory.

Follow the durable Web design standard in [`DESIGN.md`](../../DESIGN.md).

## Related documents

- Canonical design guide — [`DESIGN.md`](../../DESIGN.md)
- Web stack and token-bridge contract — [`legacy:docs/specs/20260710-web_ui_rebuild_stack.md`](legacy:docs/specs/20260710-web_ui_rebuild_stack.md)
- Product-surface projection — [`legacy:docs/specs/20260628-web_product_surface_projection.md`](legacy:docs/specs/20260628-web_product_surface_projection.md)
- Unified conversation Composer — [`legacy:docs/specs/20260831-unified_conversation_composer.md`](legacy:docs/specs/20260831-unified_conversation_composer.md)
- Client boundary — [`legacy:docs/specs/20260528-core_client_boundary.md`](legacy:docs/specs/20260528-core_client_boundary.md)
- Web design standard — [`DESIGN.md`](../../DESIGN.md)
- Local agent rules — [`AGENTS.md`](./AGENTS.md)

## Behavior owners

`legacy:docs/specs/20260704-task_mode_worker_delegation.md` (Readable initiating request projection) owns task request summaries in the conversation stream.

`legacy:docs/specs/20260715-multi_user_workspace_system.md` (Conversation Author Projection) owns participant names, You alignment, avatars, and account-transition cache removal. `DESIGN.md` (§9.1) owns the message shapes.

`legacy:docs/specs/20260628-web_product_surface_projection.md` owns these topics in Truthful unpublished capability, Deployment Configuration Projection, Unified Gateway Settings Projection, Authority and projection boundary, Repositories Projection Contract, Account Gate And My Invitations Projection, and Runtime Activity In The Thread Timeline:

- deployment-admin session authority
- Configuration file and reload behavior
- Gateway deployment-admin authorization
- Generative UI publication
- Agents worker rows
- archived Threads
- the sole Workspace switcher
- conversation-navigation ordering
- the Repositories contract
- the account gate
- Thread runtime activity

`legacy:docs/specs/20260721-provider_subscription_accounts.md` (Web And Agent Observation Semantics) owns Gateway account quota, billing, refresh, and time display.

`legacy:docs/specs/20260831-unified_conversation_composer.md` (Composer Interaction Contract, Advanced Worker Environment Choice, and Target Catalog) owns Composer layout, keyboard behavior, the advanced Worker environment choice, and per-Thread Worker targets.

`legacy:docs/specs/20261002-goal.md` owns the current Goal journey, which uses the definition-derived Goal operations for intent, cards, exact Plan decisions, Task links and cancellation.

The Goal screen shows the responsible person and actual decision actor. A granted request remains distinct from the Goal owner's applied outcome. Accepted completion retains its candidate summary and unresolved work. Task reservations without an admitted Turn stay visibly unadmitted. Run `src/screens/goal/goal-journey.test.tsx` for these local states.

`legacy:docs/specs/20260711-scheduler_recurring_event_triggers.md` owns the live selected-Workspace Automations surface in `src/screens/automations/`. It creates paused fixed-interval or monthly UTC definitions for existing Threads and projects revision-bound edit, pause, explicit UTC resume and confirmed deletion. Monthly definitions use day 1 to 28 and an explicit HH:MM:SS time, with no local timezone conversion. Create and edit send exactly one complete cadence; monthly resume must match its saved UTC rule. An open edit or resume form retains its captured revision even when polling returns a newer definition, so submission conflicts instead of silently overwriting that change. Deleted definitions remain readable with history and Thread links only. Bounded history shows individual admission attempts, current scheduler status, exact expired ranges and recorded Turn links separately. Missing or contradictory Turn publication remains inspection-required; an existing queued admission can be cancelled without repairing or resubmitting it. Unknown write outcomes require inspection before another action; switching Workspace discards its local form and isolates pending results. Run `src/screens/automations/automations.test.tsx` for these local states.

`DESIGN.md` (§9.5) owns the Draft › Plan › Execute › Review strip.

`DESIGN.md` (§3.1, §3.2, §3.3, §9.4, §12, and §13) owns:

- sidebar width
- shortcut grid
- Settings navigation
- header glyph size
- Side panel docking
- conversation hint shape
- base wrapping
- modal focus restoration

`DESIGN.md` (§11) owns the rule that surfaces ahead of a stable kernel contract stay out of published navigation and routing.

`DESIGN.md` (§9.9) owns Artifact View content inspection.

`legacy:docs/specs/20260704-vault_backend_implementation.md` (Public Workspace Secret Administration) owns Vault secret fields, mutation-response discarding, and cache exclusion.

`legacy:docs/specs/20260628-web_product_surface_projection.md` (Current Implementation Projection) owns the ordinary Workspace Vault reads and the exclusion of deployment-admin backend status from that screen and from Portability.

`legacy:docs/specs/20260711-skill_catalog_versioning_pinning.md` (Current Implementation Projection) owns catalog import, pin, and selection, and the choice not to advertise native plugin loading.

`legacy:docs/specs/20260907-mcp_catalog_management.md` (Current Implementation Projection) owns stdio MCP enablement authority.

`legacy:docs/specs/20260910-app_update_delivery.md` owns the administrator App update screen.

`legacy:docs/specs/20260715-multi_user_workspace_system.md#personal-workspace` owns personal Workspace sharing rejection.

`legacy:docs/specs/20260710-web_ui_rebuild_stack.md` (Unified Composer component boundary) owns the rule that Composer draft and logical-model selection do not survive reload.

## Implementation notes

These notes are current implementation details that the owning specifications do not state, while the owners linked under Behavior owners decide behavior.

### Assistant and member navigation

`AssistantEntry.tsx` opens the selected Workspace's backend-owned private Timeline through `thread.create` and navigates to its returned Thread identity. Opening submits no message or Turn. An archived result opens its retained history without renaming or restoring it. The control shows pending and failure states; explicit retry retains the original request. Changing the selected Workspace discards the departed entry's navigation callback. This binding requires the personal Timeline backend; the frontend does not select a Timeline from identifiers or dates.

The Sidebar **Members** entry opens the existing Account screen for the selected project Workspace. Personal Workspaces do not show this entry. The Account screen retains membership, invitation and authorization ownership. The [workflow projection owner](legacy:docs/specs/20260628-web_product_surface_projection.md#workflow-level-projection) defines these bindings.

### Conversation stream

The conversation stream uses the authorized dashboard taskInputs summaries for verified Worker request objectives. View request details retains the exact original message; absent summaries and ordinary human JSON remain verbatim. The existing Pending Request system actor's frozen outcome input is a retained S39 trace source and is omitted from the conversation; the answer or decision remains visible through its S59 Item.

### Status chips and Goal attention

Status chips retain their full single-line label under flex pressure; surrounding descriptions wrap instead. Goal attention explanations appear as full body text below the short status label.

### Turn header and conversation refresh

Conversation messages and the active Turn header resolve authorized participant names from the Thread dashboard by exact actor kind and id; the header marks the current human as You and retains recorded ids when a name is unavailable.

An open Chat or Task Thread refreshes its existing dashboard observer in the foreground every 5s while a Turn is running or pending, so newly verified request summaries become visible, and every 15s otherwise. Its item observer polls only while idle, so another client's completed Chat turns appear without reload even when dashboard and items arrive in different orders; a running Turn keeps SSE as the sole live Item writer. Administration does not opt into this poll. Overview uses the same dashboard observers for navigation-listed Tasks: working Tasks poll at the dashboard cadence; an idle Task keeps polling only while its cached dashboard still has a pending or running Turn, so a navigation race cannot freeze that active state, and rereads once whenever navigation proves a newer activity timestamp for that still-idle Thread, keeping the newer activity unresolved until a read succeeds so a failed refresh cannot pass the stale cache off as current; other Threads or Workspaces are not refreshed.

### Gateway

The deployment-admin Gateway destination at `/settings/ai-interface` presents Providers, Models, and Logical models from active redacted diagnostics. Each Provider card composes the active profile with its exact subscription account slot or submit-only API-key entry. Retained unbound Codex and xAI slots remain reachable with create, display-name update, device login, cancel, quota refresh, Log out, and Remove controls. Log out and Remove remain reachable during pending login and with logical references; each bound card lists the affected logical models, including when its slot is absent or unavailable after deletion. Profile deletion locates the exact authored source and uses its read revision through `operations['runtime.file-delete']`; subscription slot deletion remains a separate operation and routes are never rewritten or promoted.

Guided subscription setup sequences retained-slot selection or slot creation, bound-profile creation, device login, and a separate login-status observation. Once admitted, its transient setup owner stays mounted through dependency loading, failure and denial; it keeps completed steps and the persisted profile revision visible, gates actions until dependencies recover, retries the failed dependency only, and reports profile activation as restart-required. Each dependency has visible typed denial or fixed failure copy and an explicit retry; no Token-entry fallback or cross-owner rollback is added.

Models show effective context, output, input/output modalities, reasoning and canonical effort levels, and known pricing with per-leaf upstream snapshot, deployment extension, or profile override provenance. Unknown values, false, zero and explicit empty arrays remain distinct. The exact-key extension editor preserves surrounding JSONC comments and uses server validation and the read file revision. Logical models keep primary and ordered backups, failover, partial coherent capabilities, and each route's network-free availability reason visible. Their route editor preserves authored order and uses the same validation, CAS, and explicit reload workflow. File persistence, reload application, and pending restart are shown separately; active metadata remains authoritative until restart. Provider and server-default source editing remains available in the separate Configuration destination.

Account quota windows retain supplied periods and exact reset times with inspectable browser-local instants; each window shows remaining percentage once, or used percentage when remaining is absent. Unknown billing values remain unknown and zero remains zero. Temporary quota failures clear current amounts and meters and offer account-scoped refresh. A saved login without an available quota observation is labeled Login saved unless access rejection is known; exact authentication rejection offers Sign in again and explains that the login may remain refreshable. xAI costs fetch auto-top-up only on disclosure expansion or explicit refresh while expanded. Quota reads have no background poll or durable cache. Subscription cards show account-owned inference rejection and quota-exhaustion observations with their own timestamps and the existing Sign in again and Refresh quota actions, alongside the unchanged live quota response. Account list and detail reads carry these observations; rendering or refreshing them adds no quota request.

### General settings and Configuration

Workspace settings lets an authorized member attach one public GitHub repository or refresh its branch pin. The Repository card uses the Workspace configuration operation and reports whether the saved repository is ready for new Worker tasks.

General Workspace settings share the Settings shell under Workspace, read only the selected Workspace, offer display-name editing, a Knowledge entry, and governed lifecycle deletion with typed-name confirmation plus immediate original-identity recovery from the deletion outcome, and never request deployment diagnostics or runtime config. The deletion outcome retains its exact request identity only in the live mutation projection; a user who leaves or reloads that outcome cannot rediscover a deleted Workspace in Web because the public contract exposes no deleted-Workspace collection.

Configuration keeps a collapsible, keyboard-navigable relative-path file tree beside the editor on wider screens and above it on narrow screens. **Hide files** expands the editor workspace without losing the current draft or folder expansion state; the full selected path stays visible in the editor heading. Everyday configuration is directed to NanoCore’s **Server Operation Agent** in Administration (`administration.conversation-submit`) with user-granted permissions; the generic file editor remains available for inspection and careful manual edits. The apply result displays any server-returned safe-reload warnings beside the reload outcome. Its **Show schema** control reads `client.operations['runtime.schemas']()` on demand and displays the selected file kind's server-owned JSON Schema in a scrollable reference. Schema failures offer explicit retry while preserving the configuration draft; an absent kind is shown as unavailable.

### Administration

The [Web delivery issue](https://github.com/lingkaix/openkit/issues/954) tracks the remaining deployment administration surfaces.

The Tier-A Settings **Administration** screen uses the same session-derived deployment-admin authority without accepting Token plaintext. Its private administration conversation is a distinct Thread entry in the current User's personal Workspace and continues only through the dedicated administration conversation endpoint. Catalog configuration candidates are discovered from the same authorized private Thread Artifact references as environment candidates, bound to exact Artifact version and content digest, and shown with target provider or gateway identity, before/after editable metadata, base revision, and restart impact. Application is never model-applied: the administrator uses **Review configuration** then **Apply configuration** through `client.operations['administration.configuration-apply']` with payload-bound confirmation. A recorded apply outcome Artifact for that exact candidate is shown as persistence, reload, and restart separately; unknown or failed application disables Apply rather than repeating the command. Environment preparation reads an actual published Server Agent manifest and its exact configuration SHA, then keeps authored and resolved candidates in that private Thread. Result-only recovery uses the exact authored Artifact; human activation reuses the response's payload-bound confirmation and shows the shared Agent's later-admission scope, optional exact current Thread and successor prompt, configuration result, and each retained environment disposition. The globally selected Workspace separately scopes immediate-replacement Thread selection, the retained Worker environment list, current host status, and explicit whole-environment deletion. Environment inspection labels the returned Core association state and revision separately from host storage state and attachment; host availability alone does not establish reuse eligibility. Deletion is bound to the displayed environment revision, and an unknown host result requires a fresh status inspection before another effect request. The exact private candidate also determines a stable application request ID, so a fresh render cannot turn an uncertain command into a new write request.

Server audit rechecks its two existing reads on every mount and explicit **Refresh audit**. Cached rows stay hidden until the mount read succeeds. Failed reads hide prior rows; Retry only re-reads the two server operations. Unmount cancels the pending observation so its response cannot satisfy a later mount or account.

Administration candidate facts require the current administrator and exact private parent Thread reads. Each mount rechecks those authority reads before reusing a cached candidate. Existing pending, paused or failed Items and candidate reads also block new preparation, recovery, Apply and activation. Source failures and retry failure reasons hide facts and open confirmation content until a successful source read; a later generic failure cannot restore facts after denial. Keep the review component's mutation hooks mounted while hiding its output, so a dispatched command can settle and its exact outcome and attempted lock survive. Retry the current source read; never replay an effect to refresh its display. The audience owner is `legacy:docs/specs/20260909-thread_visibility_and_sharing.md` and the Web criterion is Private Administration Candidate Projection in `legacy:docs/specs/20260628-web_product_surface_projection.md`.

The published P29 component composition is an external operator procedure using existing operations. The App update receipt covers the App and Web assets, while Administration retains separate Worker candidate and activation facts. Neither proves NanoHost replacement, a completed component sequence or a qualification Turn. See `scripts/host-worker-update/README.md` for the operator boundary; Web does not add host control or an automatic continuation.

### Server operations

Successful account transitions remove Settings and Operations read caches before account admission. Pending reads from the previous account cannot restore that cache. My admin access refreshes its current authorized read after a default selection. Gateway login, cancellation and logout publish immediate status only while the exact query captured at mutation start still exists; a replacement account query cannot receive the old response. A configuration save marks its file stale without immediately replacing an unsaved draft. The transition preserves unrelated queries and pending mutation state. Run `AdministratorAccountCache.test.tsx` with `ConfigurationScreen.test.tsx`, `AiInterfaceScreen.test.tsx` and the Account regressions for this boundary.

Settings Administration **Server operations** at `/settings/server-operations` projects the existing `diagnostics.app` and `administration.cleanup-read` operations independently of the selected Workspace. Current session authority is checked by each read. Refresh never starts maintenance or cleanup. Health preserves boot subsystem reasons, product admission, maintenance, update qualification, stored host observation age, process memory and Telemetry configuration as separate facts. Cleanup preserves all seven sources, coverage limits and exact recorded or unknown evidence; its source-record disclosure supplies inspection correlation rather than a new cleanup action. Failed or denied observations hide prior rows. Unmounted pending reads cannot satisfy a later mount. The supported maintenance links keep their existing owners and guards. This screen adds no whole-server recovery or standalone Policy editor. Run `ServerHealthPanel.test.tsx`, `AdministratorCleanupPanel.test.tsx` and `ServerOperationsScreen.test.tsx` for focused UI evidence, and `e2e/server-operations.spec.ts` for the isolated browser journey.

### Vault

Vault secret creation requires an entered secret kind; the existing grant action creates a gateway grant that is bound to the selected MCP server through `catalog.mcp-binding`.

`VaultSecretsPanel` projects retained grant targets, visibility, lifetime, expiry and decision lineage. Its explicit Create and Narrow controls share a restriction draft; blank fields preserve existing restrictions during narrowing. Shared-schema validation runs before mutation creation; rejected restrictions and transient secret input clear with fixed safe text. Narrowing uses `vault.grant-narrow`, refreshes inventory and requires explicit replacement binding. It discards mutation responses, blocks overlapping actions and requires refresh after an unknown or failed mutation without replay. The existing selected-Workspace key resets drafts on scope changes. Run `VaultSecretsPanel.test.tsx` and `settings.test.tsx` for focused grant and secret cache evidence. The HTTP operation also supports metadata narrowing while locked, when this Web panel is hidden.

The accepted ordinary Workspace Vault placement is read-only and uses exactly `client.operations['vault.reference-list']`, `client.operations['vault.grant-list']`, `client.operations['vault.injection-plan-list']`, `client.operations['vault.injection-receipt-list']`, and `client.operations['vault.use-list']` for the selected Workspace. It does not request or project deployment-admin backend status.

The separate Tier-A Settings Administration **Vault backend** surface at `/settings/vault-admin` uses `client.operations['vault.status'](input)`, `client.operations['vault.unlock']({ masterKeyBase64 })`, and `client.operations['vault.lock'](input)` with session-derived deployment-admin authority. It projects backend kind, state, and redacted diagnostic. When unlocked, its selected-Workspace secret panel lists redacted references and grants, accepts new or replacement material through a password field, creates gateway-only MCP and separate runtime-env grants, and revokes secrets or grants. Secret fields clear on submission and Workspace changes; mutation responses are discarded and only whitelisted inventory is cached. Unlock accepts an existing base64 master key through a password field cleared on submission; key material never enters query or mutation caches, browser storage, URLs, or errors. Lock and unlock require explicit actions and refresh status on success. Pending requests block overlapping actions and key edits; denial hides status, and Retry rechecks status without replaying a mutation. [Core Policy](../../docs/core/policy.md) and the multi-user Workspace specification own that authority separation.

### Usage and audit

Audit rows retain the recorded actor kind and exact stable identity plus Workspace, Thread and Turn lineage. **Actor not recorded** means that the event does not identify an actor; Web never uses the current viewer or Turn initiator as a replacement. The recorded Thread link uses the existing Chat route and current server audience checks. A `turn.interrupt` success event identifies the actor whose Stop request was accepted; it does not prove that backend cleanup finished. Original historical gaps remain missing, and failed reads keep their existing unavailable state. Producer and replay semantics belong to the Audit owner.

The live Tier-A board-17 **Usage & audit** screen is implemented as a read-only projection scoped to the selected Workspace. It uses exactly `client.operations['usage.read']`, `client.operations['audit.workspace-list']`, and `client.operations['permission.workspace-list']` with that validated Workspace, and it never calls or projects `client.operations['audit.server-list']`. The separate Settings **Server audit** surface at `/settings/server-audit` reads `client.operations['audit.server-list'](input)` and `client.operations['permission.server-list'](input)` independently of Workspace selection. NanoCore derives deployment-admin authority from the current browser session; Web never requests Token plaintext and shows access denied with explicit retry. Both surfaces whitelist and redact display metadata before caching, omit private payloads, and remain read-only. Server audit does not claim complete deployment audit coverage.

Shared audit rows preserve the recorded event time (`occurredAt`, falling back to `createdAt`) and permission-decision creation time in their safe display projection. Server audit remains deployment-admin scoped; Usage & audit remains selected-Workspace scoped. Both show local date/time with its timezone and retain the exact ISO timestamp in semantic `time` markup; missing time is explicitly unavailable. Usage measurements additionally show their recorded time and logical-model attribution. Known Gateway input, output, cache-read, cache-write, total and estimated-cost sources receive distinct display labels; unknown sources retain a neutral label rather than an inferred metric. Measured rows precede a collapsed capability-call disclosure. Raw source strings, provider/runtime identifiers and payloads stay outside the display projection; no aggregate or billed-cost claim is derived from these rows.

### Workspace changes

The Repositories screen, route, navigation entry, and data hooks are removed. Workspace changes continues to project synchronization records and non-Git review/apply. Hosted publication uses selected vendor MCP through the Gateway.

Review cards prioritize changed paths, status, risk and change counts; exact record identifiers and full diffs remain available through native disclosures. Low-level synchronization inventories stay under diagnostics, while apply results and recovery decisions remain visible.

### Catalog

The live Tier-A **Catalog** screen projects selected-Workspace Skill, MCP, and Agent Plugin catalog management through `client.operations`. It imports SKILL.md files, Skill folders or explicitly selected ecosystem sources, pins current Skill versions, creates inactive MCP configurations, toggles enablement, and imports plugin.json packages. The curated choices are Anthropic Skills, OpenAI Skills and the OpenKit repository Skills folder. Choosing a source only fills the form; Load retains one inactive Skill through the existing import, and Use selects its version. Fresh Skill and MCP fields keep actual values empty and show examples only as native placeholders; import stays disabled until its required values are entered. Directory uploads snapshot selected files before resetting the native input, so the live FileList cannot disappear during submission. Browser File API folder uploads include regular files only and cannot preserve executable flags or empty directories. Writes stay disabled while disconnected. Run the complete Workspace test suite and Web e2e for catalog changes.

### Generative UI

The live Chat surface renders `generative-ui-reference` Thread Items through the eight native A2UI types mapped onto OpenKit primitives.

Generative refresh and action results preserve changed scalar fields from the rendered surface as a local draft. Surface construction has no ref side effect, so React Strict Mode cannot direct draft reads to a discarded surface. The presentation regression runs inside the same Strict Mode as the app.

### Appearance, All components and Diagnostics

Settings **User > Appearance** (`/settings/appearance`) holds the persisted theme, a short live preview that follows the chosen theme, and the component gallery as a collapsed **All components** disclosure. The gallery shows every primitive, grouped in review order, and the native Generative UI catalog rendered from fixtures through the same host renderers as live Threads. It loads only when expanded; `/settings/appearance/components` opens it expanded. Every user can see it and it reads no server data, so it is the proving surface for design-system changes; `src/screens/settings/AppearanceScreen.test.tsx` fails if it touches the Core Client.

Settings **Administration > Diagnostics** (`/settings/diagnostics`) holds the selected-Workspace evidence bundles, runtime evidence and package snapshots, and is the single Web placement for future developer-facing inspection panels after their contracts and authorization are accepted. It renders no component specimens. The retired `/settings/debug` address redirects to Diagnostics with a link to Appearance → All components.

### Shared modals

Shared Modal surfaces stay within the padded viewport and scroll long content so confirmation controls remain reachable. React Aria continues to own focus containment, Escape dismissal and focus restoration.

### Deployment backup

Settings **Deployment backup** at `/settings/data-root-backup` creates and verifies deployment data-root backups through `client.operations['backup.create']({})` and `client.operations['backup.verify']({ backupId })`, independently of Workspace selection. It uses session-derived deployment-admin authority with access-denied retry and no Token plaintext. Creation is explicit; verification accepts the returned ID or a known ID. Summaries whitelist the backup ID, mode, consistency, start/completion timestamps, file count, total bytes, and checked-file count; inventory paths and raw errors are omitted. Retry never automatically repeats creation. A current mount must finish its own administrator read before either backup action is available; fresh cached or abandoned reads cannot admit it. A failed read blocks effects, and denied observations stay hidden through retry.

### Workspace access recovery and disable user

Settings Administration **Workspace access recovery** at `/settings/workspace-access-recovery` explicitly loads `client.operations['workspace.access-recovery-read']({ workspaceId })` and submits `client.operations['workspace.access-recover']({ workspaceId, ...input })` with a new request ID and the loaded registry revision. It shows only workspace ID, owner user ID, administrator role, and registry revision; transfer-to-self requires typing the workspace ID. **Disable user** at `/settings/disable-user` starts with no target and requires matching typed user ID confirmation before `client.operations['user.disable']({ targetUserId: userId, ...input })`. Its summary contains only user ID, disabled status, and disabled timestamp. Both surfaces use the signed-in session’s derived deployment-admin authority with no Token plaintext; denial hides results and Retry probes access again. Mutation errors never automatically replay actions, and recovery failures require a fresh state load.

Workspace access recovery rechecks administrator authority on every mount. Pending, paused or failed current reads disable recovery effects, including transfer after its exact confirmation was already entered. An abandoned read cannot admit a later mount. Read retry performs no recovery action. The current-read regression is in `src/screens/settings/AdminRecoveryScreens.test.tsx`.

### App update

Settings **App update** projects deployment-admin `app-update.prepare`, `app-update.start` and `app-update.status` through `client.operations`. It is scoped to the deployment, independent of the selected Workspace. The administrator supplies a published release tag, release attribution commit and App digest, reviews the immutable prepared source and explicitly consents to maintenance; the host receipt owns the result across App restarts. The deployed host helper must be configured before this surface can perform an update. Each mount checks current administrator authority before offering actions. A diagnostics denial blocks effects; an ordinary diagnostics failure remains local after current admission and adds no readiness prerequisite. Existing prepared receipt, maintenance consent and unknown-start ownership remain intact.

### Composer

New Chat opens its accepted originating Thread as soon as Thread creation completes, while the synchronous first `conversation.submit` remains pending. Thread progress and Stop follow the authoritative dashboard. The existing submission mutation cache carries the full draft and request identity across this route transition; pending submission blocks duplicate Send, failure retains that same request for explicit retry without creating another Thread, and success clears sent text, attachments, and Worker environment choice and creates a fresh request identity. The chosen agent and logical model remain selected for the next message. A route-local request marker permits the eventual receiving-Thread handoff only while the user is still viewing the submitting conversation; switching conversations or Workspaces cannot be overridden by a late completion. Drafts remain in memory and do not survive reload.

Chat and Task Composer target availability follows changes to the current Thread's latest observed Turn identity or status, including SSE completion and the existing foreground dashboard refresh. Only that Thread's target catalog is refreshed; NanoCore still decides whether a Worker is available. Send and Enter require an exact available catalog target and an admitted selected model; catalog loading or lost eligibility retains the draft and request identity.

The existing `+` chooser exposes Advanced settings for new Task Worker work: default new environment or explicit retained-environment reuse, with readable source provenance, labeled local creation time to distinguish same-source environments, and eligibility. Selection previews use the existing administrator-scoped environment reads; structured submission forwards the exact choice for send-time revalidation by actual receiving-Thread admission, preserving idempotent replay after transport uncertainty; errors retain the draft and choice rather than silently creating fresh storage.

The Composer Agent selector shows target descriptions and availability reasons through React Aria label and description slots.

The Composer's lower row includes a React Aria reasoning-effort selector only when the selected logical model advertises reasoning levels. Options follow the canonical effort order. Active Threads preselect the latest recorded admitted Turn effort only while that model advertises it; starter conversations have no Thread preselection. The existing structured submission forwards explicit effort and preserves both effort and omission with the full draft and request identity after failure or transport uncertainty, even when the catalog or dashboard refreshes. An effort removed from current advertisements remains explained in the retained retry draft.

An Assistant submission returning the typed `499 provider_call_aborted` confirms that its admitted Turn was interrupted. The Composer retains the full draft and explains that the next explicit Send starts a new Turn. That Send mints and stores a fresh request identity before dispatch; if the new attempt then has transport uncertainty, its retry reuses that new identity and the same draft, including target, model, Artifacts, and Worker environment choice. Other failures keep their existing exact-retry behavior. A local abort, a Stop click, or an untyped error is not cancellation proof, and this path never automatically resubmits or clears the draft.

### Goal

Goal uses one server-backed journey through `client.operations`: create with an optional origin Thread, revise intent, create or edit and cancel cards, inspect separate proposed and active immutable Plan versions, decide the exact shared Plan or completion request, read linked ordinary Tasks, and cancel the Goal. The view displays exact commitment bytes and digest and current request claim state. A completed Task leaves the Goal open. UI drafts remain local, while TanStack Query owns the joined server view; explicit retries retain the original command payload and request identity. Connection uncertainty, pending mutations and closed Goals disable writes.

`ConversationGoalGroups.tsx` joins current Goal views with the authorized Thread list for Sidebar groups. Card identities and retained Task links determine membership; each linked Task retains all recorded Turn attempts, including archived history. Missing Tasks remain unavailable. A failed source read hides cached child facts and offers a read retry. Expansion resets with the Workspace and performs no receipt update or work admission. The [Goal navigation owner](legacy:docs/specs/20260628-web_product_surface_projection.md#goal-navigation-groups) defines this projection.

### Thread chrome and side panel

Thread header icon commands use 20px glyphs in 32px square buttons without inherited horizontal padding. Shared icons retain their declared width inside flex layouts and inherit the active theme foreground. Task thread headers show the sidebar Worker-task glyph at 20px in a nonshrinking titled span labeled Task.

The Thread Side panel indexes each referenced Artifact version once, even when multiple Turns attach it. Conversation history retains every reference, and file-change records remain individually visible. The Thread layout uses a CSS container query: the conversation retains a 32rem minimum and the 15rem auxiliary panel docks only from a 47rem container width. No viewport listener or duplicate panel tree is needed. The conversation side panel reuses the stream Item renderer so saved outputs and file-change records keep the same type labels, version or change kind, full wrapped names, and inspection actions. Its list scrolls vertically; Artifact subtypes are shown after loading the referenced content rather than inferred from a title.

### Primitives and lenses

Primitive status pairs are owned by `src/primitives/status.ts`; CountBadge and PhaseStepper reuse those pairs while retaining their distinct accent and foreground-only states. `src/primitives/ObservedState.tsx` is the shared freshness presentation for externally observed state: it shows the observation instant and Fresh, Stale, or Retained status, with server observation time preferred and the client last-successful-fetch time used only where the API has no observation field. Workspace Overview composes the live per-Workspace attention, conversation-navigation, and Workspace-dashboard reads across every member Workspace, merges their rows without a second cache, keeps each Workspace failure and retry independent, and Portability hooks infer result shapes from the Core Client.

### Thread runtime activity

Existing Item-backed approval, input and correction controls remain the interaction owners; account transitions clear activity through the same dashboard cache.

### Portability

The product-surface Current Implementation Projection states project-Workspace rebind with ephemeral credential handling. Rebind and an already open confirmation require a currently successful Vault read. Failed or denied reads block submission; denied rows remain hidden through retry. The shared Vault hook cancels departed observations and checks each new mount.

Portability downloads a created project-Workspace export through a same-origin `GET /api/app/workspaces/:workspaceId/exports/:exportId/archive` text link with encoded path segments and a new-tab indication, so native response errors do not replace the Portability page. Ordinary archive import is absent. The signed-in Better Auth session is unchanged.

### Package checks and code placement

`src/test/setup.ts` gives Testing Library's asynchronous queries and `waitFor` a shared 3000 ms bound for scheduling contention during parallel package tests. These unit waits prove eventual UI state, not a product render-time budget; measured initial Knowledge controls appear in about 100–205 ms alone and within 2s under CPU contention. Explicit per-wait bounds and Vitest's 10000 ms case limit remain in force.

The Chat stale-refetch regression queries and asserts completed Markdown content in one `waitFor` callback, because stream-drop rendering can replace a previously found DOM node while keeping the same message visible. It still checks exact content, one retained completed item after the stale response settles, and unchanged read/subscription counts.

Chat starter Recent stays in loading treatment while Workspace/identity discovery or conversation navigation is unresolved and shows its empty block only after a successful empty navigation read. Failed reads retry their own query; unavailable Workspaces and disconnected reads use error treatment. Its regression defers discovery and navigation separately and checks that neither pending stage shows the empty block. Overview ongoing-work tests query card headings so the required sidebar conversation labels do not collide with card titles.

Knowledge unit journeys paste complete draft values through user-event into focused fields, retaining accessible selection, submission, retry and authoritative-refetch assertions without replaying unrelated keystrokes. The cross-Workspace draft cases check Vitest's abort signal at user-event waits and before changing the shared Workspace store, so timed-out input cannot continue into a following case.

Material proposal review loads file-backed text through the authorized exact-version Artifact download, whose original digest header Core exposes to allowed browser origins, verifies complete UTF-8 and the digest within the 16,777,216-byte Material bound, and hides prior text while a different identity loads or a read fails.

The Material handoff self-check proves revision delivery through the verified worker-seen projection after the simulator completes its question-raising Turn; it checks that the current-turn field is unavailable after that terminal proof. The browser-free `e2e/_lib/servers.spec.ts` regression drives the same warm-Worker `conversation.submit` path, observes terminal SSE, checks the exact Context Package revision and digest, and preserves a distinct next revision queue across Core restart. It also verifies one durable, decidable Pending Request survives that restart, answers through the real Core Client operation, observes terminal SSE on a distinct later Turn of the same Task, and checks the answer Item, delivery association, and complete frozen input in that Turn's retained Agent Environment Package. It additionally verifies that the checkpoint-free answer Turn owns an accepted Context Package digest, consumes the exact queued Material revision, and preserves both projections across a second Core restart.

The Web fixture-cleanup regression injects a failure at a surviving provider-profile write and checks removal of both owned roots; process-cleanup probes read Core lock bytes after their Web-child readiness marker and admit only positive integer PIDs from every marker and lock read, keeping empty or incomplete publication in the polling path and guarding cleanup against non-positive signal targets. The startup-failure probes also retain the actual spawned children and detached process groups, so an assertion failure before marker publication can kill and reap them before awaiting startup settlement. Their emergency cleanup retains ownership of any late startup spawn until settlement. One controlled assertion-failure regression checks that both a real leader and its SIGTERM-ignoring descendant are gone. The isolated Web fixture seeds the surviving Demo Workspace, membership, Agent and inference configuration without a host repository resource, following the accepted host repository retirement. Its authored Agent image receives explicit synthetic digest-bound empty defaults through the built `writeWorkerImageSettlement` and `admitWorkerImageEnvironment` seam used by the Worker MCP smoke; the browser-free restart regression checks production native-environment resolution before and after Core restart. This fixture evidence does not qualify a real image or install a production admission default. The isolated simulator-backed Web stack seeds a visibly synthetic local NanoHost Epoch after Core startup and after a Core restart in its disposable data root, matching the simulator unit-test precondition. Non-simulator stacks receive no synthetic readiness. Production backend-session validation stays enabled. These checks prove Web and Core interaction against the simulator; they do not prove real NanoHost readiness or Worker execution on a deployed server. The Material self-check exercises Artifact review and acceptance at 800×600 without page-level horizontal overflow. shell-smoke verifies Settings and Chat at 600 and 742 without page-level horizontal overflow, and persistent left navigation at 800. The isolated Playwright stack can restart only NanoCore on its existing port and data root while keeping the Web process live, and its final stop still owns complete process and temporary-root cleanup. Browser box measurements at the supported viewport floor are the deciding layout check rather than JSDOM class assertions.

Use `useConnection` in `src/app/core-client.tsx` for the shared `core.meta()` connection probe; General Settings reads its Workspace through `useSettingsWorkspace` in `src/screens/settings/data.ts`. Composer files are client drafts (`src/screens/chat/file-drafts.ts`) and create no Workspace Artifact; the Artifacts screen alone imports through `useImportWorkspaceArtifact` in `src/screens/artifacts/data.ts`. Sidebar, starter Recent, and Overview activity destinations share `conversationThreadPath` in `src/screens/chat/data.ts`, preserving encoded owner identifiers and unknown activity opening Chat; Sidebar active matching remains cross-mode and includes nested Thread routes.

The shared Composer shows a fixed error message in Attachments when the selected files exceed the combined 1,000,000,000-byte limit (`src/primitives/Composer.tsx`).

Material, Artifact review, and Goal screens read their registered route through `useSurfaceParams` in `src/app/route-params.ts`, which decodes the encoded pathname once and preserves literal percent escapes such as `%2F`. Material selection, Action Center Artifact inspection, and the review return link encode each owner identifier separately. The focused route regressions check destination operation inputs; `e2e/material-deep-links.spec.ts` checks browser navigation and reload against controlled operation responses. This browser check proves routing, while the Material handoff self-check remains the simulator lifecycle check.

**jsonc-parser** is scanner-only JSONC syntax highlighting for the native configuration textarea; NanoCore remains the parser and validator. **markdown-it** is the parser already supplied by A2UI, directly configured for readable assistant reports. Raw HTML is disabled, images remain escaped text, and only explicit HTTP(S) links are navigable. Human messages and raw evidence remain verbatim; the Web projection does not change App API, remote MCP or administrator CLI message text.

### Account, theme, and invitations

The current account boundary uses `client.operations['workspace.list']({})` for admission, opens the account gate only for the exact typed `401 core.auth.unauthenticated`, offers the existing email/password sign-up and sign-in operations, exposes the existing `bootstrap.consume` first-server flow directly through **Use bootstrap token** as well as after the exact incomplete-bootstrap sign-up refusal, and exposes sign-out on the authenticated Account route; focused tests and the isolated server-mode browser journey cover this boundary, while real-use proof remains [#247](https://github.com/lingkaix/openkit/issues/247). The personal Workspace keeps its owner role display but exposes no sharing-management reads or controls. The first-run welcome links Workspace creation and names the existing Administration path for Worker-agent preparation and owner-direct Policy activation without adding another operation.

The Appearance choice (System, Light or Dark) applies to the document root, so account pages, native selects, and React Aria portals share the selected color scheme; System follows the operating system. Colors come from the pinned `@adobe/spectrum-tokens` package: `pnpm tokens:generate` rewrites `src/styles/spectrum.generated.css`, and `test/spectrum-tokens.test.ts` fails when it is stale. Existing tabs rehydrate theme changes from browser storage. The Workspace switcher lists Workspaces the signed-in user belongs to through an active membership and persists an explicit authorized selection in `openkit-workspace`, scoped to that identity's personal Workspace. It restores the selection after reload only when that Workspace remains authorized; account transitions clear it. Workspaces visible only through current administrator eligibility are opened from Settings → Administration and stay out of the switcher. The sign-in form fills the viewport and follows the stored Appearance choice. `/login` uses the same account boundary as other routes and redirects admitted users to Overview. Composer attachments use a React Aria popover dialog with Escape, outside-interaction dismissal, and focus restoration.

Account groups the current Workspace name, id, role and non-owner leave action in one card. My invitations prefers names from the existing authorized-Workspace admission cache, keeps ids secondary, and uses an explicit id fallback for Workspaces outside that authorized collection without adding a metadata lookup.

The Workspace switcher includes only rows with active membership, including active members admitted through administrator access. Administrator-only rows with absent or removed membership appear separately in Administration and can be opened for inspection. The caller-owned active personal Workspace scopes persisted selection and supplies the private Administration conversation; a foreign personal Workspace never supplies either identity. Selection uses the required relationship fields without a separate session lookup; explicit authorized route selection still applies. Confirmed self-leave removes the departed Workspace from account admission, discovery records, and sidebar summaries before rediscovery, so pending or failed refresh cannot retain it as a choice. Self-leave aborts in-flight Workspace reads and refuses new ones without cancelling mutations, resuming reads only after a non-departing failure or fresh active admission.

### Inclusion count

The ordinary-user inclusion count and roadmap dispositions are stated by `legacy:docs/specs/20260628-web_product_surface_projection.md` under Decision and Current Implementation Projection.

### Chat and Task outcomes

Chat and Task Thread streams render non-secret pending user-input requests as accessible inline text or option controls and submit one complete answer map through `client.operations['question.answer']`. Pending submission is disabled, and a failed command retains its exact map and request identity for retry. Secret-bearing, connection-checking, or disconnected requests remain visible without a submit action. An approval request remains actionable after its raising Turn ends; authoritative pending-request state closes its inline controls immediately when resolved, ended, or inspect-only. Later-Turn decisions and answers correlate to their original request by request identity.

Conversation approval requests retain their resolved outcome beside the original request. Unavailable controls explain their state; pending decisions disable repeat submission, and failed decisions retry the same request identity.

Chat and Task headers show a failed latest Turn and its recorded error from the existing dashboard projection after a reload. An earlier accepted status Item remains history; displaying the failure never resubmits work.

Approval decision cards show the recorded user display name or system actor, matching request, reason where the system operation establishes it, time and source. Recovery denials explicitly label inherited timestamps and missing recovery time; human client and reason fields remain unrecorded rather than inferred. Record identifiers stay in a disclosure.

Failed Turns retain their recorded dashboard errors in conversation history after later Turns finish, including failures with no Items. Interleaved Items keep their log order; each historical error appears once after that Turn’s last Item group. Latest failures remain in the header and do not offer an automatic retry.

### Knowledge retrieval

Every production Knowledge caller in `screens/workspace/data.ts` uses the definition-derived `client.operations` map with one Workspace-bound argument. The existing notebook entry, Source, retrieval, manager and proposal-decision hooks retain their retry, request identity and Workspace-cache ownership.

The Retrieval panel uses the derived-index read only for availability and failure state. It does not expose a separate tokenizer-term inventory; ranked retrieval belongs to the Retrieval Kernel.

Retrieval preserves selected-hit order while composing titles and previews of at most 240 characters from the selected Workspace's existing authorized Knowledge read. A hit is resolved only when its qualified page scope names that exact Workspace and its object id matches the current page. The threadless App search returns no trace identity. Current content may differ from the search result and is not a retrieval-time snapshot. Each available hit links to the existing full-content display. Missing entries, another owner's matching page path and failed current reads show content as unavailable, including when a failed refetch retains cached data. Workspace changes hide results from another Workspace, and excluded hits retain only their existing reason labels without content enrichment.

### Artifacts and typography

Chat and Task Artifact references share an on-demand View content dialog in the stream and side panel. It uses the existing exact Artifact read, requires the message version to match, and renders recorded workspace-change paths and patch bytes with a full-content disclosure. Failed reads expose retry; inspection never applies or decides changes.

Context chips and menu triggers bound compact labels without losing full accessible names; menu choices wrap inside a bounded popover.

Artifacts lists only the server-projected deliverable catalog, with a wrapping full title, kind and version. Search results and inventory selections preserve Workspace and Artifact identity in the URL, opening the existing exact-content preview after reload. Missing or unauthorized targets never select another output. Internal file-change reviews remain in Workspace Changes. `Add to conversation` means the existing exact-version imported-file reference command: it records a reference in an idle conversation and starts no Agent work. Produced outputs remain ineligible, with an explanation directing further work to composer attachments.

The explicit Artifact import accepts arbitrary original files, including empty and binary files, through `client.artifactFiles.import`. It hashes bounded Blob slices and sends original bytes separately from metadata. Imported originals retain exact SHA-256 identity, media type and byte length. File-backed inspection shows metadata and an exact-version **Download original** link; it does not decode arbitrary bytes into a text diff. The server rechecks current access for each download. The per-file limit is 1,000,000,000 decimal bytes; free-space admission can refuse earlier.

`ArtifactVersionHistory` reads `artifact.version-list` and `artifact.version-read` through the existing query owner. It shows the selected exact version, parent, actor and publication lineage. A head refresh does not replace the selected historical preview or its download. Explicit next-version publication uses `artifact.version-commit` for inline text or `client.artifactFiles.commitVersion` for original file bytes. The form preserves its observed parent and uncertain request, and a conflict requires an explicit refreshed parent choice. Historical inspection does not enable current-version introduction. The component regressions and `e2e/artifact-versions.spec.ts` cover this flow against their respective test subjects.

`ArtifactCandidateSets` groups distinct exact versions for explicit human comparison and records each selection through `evaluation.candidate-set-select`. Existing conversation draft pins and Context admission own next-step use; only Send starts work. `ArtifactJudgements` and `MaterialJudgements` show target-owned attributable assessment history. `evaluation.judgement-add` records an assessment without changing a Review decision. `material.range-correct` applies or rejects one exact UTF-16 original range through the existing Material revision owner and reports stale or conflict without rebasing. The new evaluation specification owns the record and candidate-set shapes; S16 retains content and decision authority. A dirty or saving main Material editor blocks range Apply. Pending or uncertain Apply disables main editing until the existing request and current baseline refresh settle, so a revision refresh cannot discard new draft text.

### Conversations, Overview, and Agents

Conversation row hints open to the right with ordinary library viewport flipping, stay pointer-non-interactive so they never intercept the next row, clamp the visible title to three lines, and keep the description on separate wrapping lines inside a viewport-bounded overlay. The row button retains its full accessible name and description on hover and keyboard focus. The starter's Recent list reuses the same authorized order and opens the corresponding Chat, Task, or Goal route. Foreground polling and lifecycle invalidation refresh the projection; failures hide status dots and expose stale/unavailable state with Retry.

Overview routes Workspace Review and synchronization recovery attention rows to Workspace changes even when they have no Thread. Decisions remain on the existing review surface, where users can inspect the changed paths and evidence first. `/` is the application entry alias and is canonicalized to `/needs-you` in place after the frame's first commit, so the first screen is always Needs you. Overview combines current Action Center attention with every ongoing Task and Goal from authorized conversation navigation, and adds a bounded Finished recently section from the existing `workspace.dashboard` projection: completed Turns newest first, with the completion time, Artifact count, summary and the Thread link; that projection rereads in the foreground every 15s. Task rows use the authorized Thread dashboard to show Queued with the queue wait, Running, or Failed with the server-authored summary; idle Tasks appear only when that dashboard proves failure. A denied or missing dashboard read drops the projection instead of keeping cached detail, and a failed read marks the row Status unavailable with one alert whose Try again rereads the failed observers. It retains waiting times and direct approval Allow/Deny controls, keeps Goal and Workspace reviews in context, refreshes activity after decisions, and replays uncertain requests with the same identity. Decision errors and retry controls remain bound to their originating Workspace.

Agents reads selected-Workspace current Workers through `client.operations['worker.list']` above the separately labeled configured catalog. Worker rows are keyed by Thread and show recorded state, a Last recorded timestamp that is persisted status rather than live liveness, the exact known current Goal/Task assignment, and the existing Task conversation link. Row `stale` is labeled Setup outdated for setup-generation continuity and is not combined with disconnected fetch freshness, which stays on Worker read may be stale. Package preference, last-used model (restricted or unavailable when the server says so), selected MCP/tool policy, and bounded policy counts stay behind native details. Unknown or null policy default/enforcement labels are Not reported; a wholly absent filesystem, network, or process dimension is Not recorded. Refresh workers refetches that read without catalog health refresh. A stale or failed Worker read never becomes an empty success, and an absent selected Workspace is not shown as an empty Worker inventory. Catalog entries with no authored role display Worker, including unknown or unavailable supply; runtime names never imply Coding or another role. Catalog presence alone does not make an Agent ready or running. Disabled catalog entries state that they cannot start work using fixed text derived only from the public status; private manifest readiness reasons are not exposed.

### Status inventory

The current React baseline includes the app shell, Spectrum 2 light and dark token bridge, sidebar-triggered global application search, one persistent selected-Workspace switcher, one active Conversations list with the Assistant entry below it, archived Thread recovery, the Settings Appearance component gallery and Diagnostics inspection panels, the deployment-admin Administration private conversation and retained-environment inspection and deletion controls, the deployment-admin Configuration file tree and JSONC editor, the deployment-admin Gateway destination for Providers, effective Models, Logical models, subscription accounts, API keys, and revision-protected configuration, live Chat, Task, Goal, Overview, selected-Workspace Agents, Knowledge, Artifacts, Recovery, Portability, Workspace changes, Workspace Vault, Usage & audit and Channels, the bounded live Plane 1 Material surface, live fixed-interval Automations, and internal unpublished Generative UI review implementations. The Material surface includes identity, editing, immutable-revision history and comparison; one singular Thread binding with inclusion and queue state; and version-keyed Artifact Review proposal, base, and current comparison with conflict-safe decisions and historical decision evidence.

Search message hits preserve Workspace, Thread, and Item identity in the Thread URL; the timeline uses that existing Item anchor to place and focus the matched message.

Thread and Overview approval cards show the bounded summary and the responsible user’s loaded complete exact effect as labeled plain text before enabling grant, including the scope and lifetime of a Goal domain grant. Unavailable detail states `Exact effect unavailable; approval disabled`; authorized denial and withdrawal stay available under the current request state. Detail is supplied by the existing Thread dashboard, without a preview acknowledgement command.

Prepared Worker environment review displays the measured image identity, the defaults digest and default names before admission. Activation binds both digests in the existing canonical confirmation; values are admitted only by NanoCore after fresh exact-image inspection.

Workspace review diff presentation uses the shared patch byte decoder for both UTF-8 text and exact encoded patches; presentation decoding does not change the retained bytes or digest.

Workspace discovery and account admission use `client.operations['workspace.list']({})`; discovery selects each summary's nested Workspace record. Workspace resources, Thread creation/read/items/dashboard and Turn details use the corresponding derived operation methods with one selector object. Account admission and switcher discovery remain separate TanStack views, so tests that control their timing provide explicit successive responses from the same operation. The event stream continues to use the existing Core Client subscription.

Artifact inventory, inspection, import, introduction, Action Center Review decisions and Administration inspection use definition-derived `client.operations` with explicit selectors. Existing cache keys, request identity, byte digests and Review refetch ownership remain with their hooks.

Conversation targets/navigation/submission, Task entry, attention reads, approval decisions, question answers and withdrawal use definition-derived `client.operations` with one selector object. Existing retry identities, caches and exact-effect disclosure remain with the Chat and Workspace hooks.

The Operations screen invokes `automation.*`, `scheduler.*` and `recovery.*` through `client.operations` with complete logical selector objects. Recovery retry preserves Workspace, Thread, Turn and request identities; its UI checkpoint id is excluded from the strict request. Optimistic state, rollback and frozen retry identities remain covered by `screens/operations/operations.test.tsx`. New recovery effects require current successful reads. Worker queries project the selected Workspace before caching, while the existing API still receives an empty input. Command settlement reads remain with their originating Workspace and retain the same query through selection changes. A canceled or paused cached success cannot settle a command, and a read started while the command is pending cannot settle it. Ordinary read failures retain recorded evidence and Inspect; typed denials hide prior rows through retry. Every frozen request, originating Workspace and unknown-result lock remains owned until its existing settlement condition. `AppSearch.test.tsx` checks current-search denial and cache freshness; `AdministratorAccountCache.test.tsx` checks successful account transitions dispose Settings and Operations reads without clearing unrelated queries or pending commands.

Portability submits `workspace.export` through `client.operations` for administrator export; archive download uses the same-origin GET href bound to the created export handle.

Generative presentation reads, refreshes and actions use `client.operations` with complete selectors and preserve deliberate action request identities.

Workspace Changes uses definition-derived `client.operations` for all fifteen synchronization reads and decisions with explicit Workspace and child selectors. Existing request generation, mutation state, refetch ownership and UI outcomes remain with the hooks.

Account invitation decisions, selected-Workspace member management, leave and ownership transfer use canonical `client.operations` inputs with logical selectors and retained request IDs. Their UI confirmation, conflict refresh, exact retry and selected-Workspace reconciliation remain in the account owner.

Workspace creation, read and rename, Workspace dashboard, Thread list/rename/archive, Turn start/interrupt/feedback use the definition-derived Core Client operation map with complete logical inputs. Existing request identities and UI outcomes remain owned by their current mutation hooks and screens.

The local self-check's answer waits share `e2e/_lib/question-answer-response.ts`, which observes the browser's exact `question.answer` POST rather than an internal worker continuation. Operation response waits match the exact canonical operation path and POST method, including successful and denied `workspace.invitation-create` submissions; Material response waits use their canonical operation paths and POST methods. The E2E successful-response and visible-answer checks exercise the predicate.

Configuration, Administration and Gateway settings call canonical `runtime.*` and `provider-subscription.*` entries through `client.operations` with complete logical inputs. Exact file revisions, draft retention, account pair identity, reload truth and redacted quota views remain owned by the existing services.

Agents and Catalog hooks use canonical `client.operations` inputs with complete Workspace and resource selectors. Existing request identity, cache invalidation, disconnected states, exact Agent detail refresh, uploaded tree bytes and immutable version selection remain with their hooks and screens.

Material hooks and Artifact Review Material comparisons use `client.operations` with complete Workspace, Thread, Material and revision selectors. Request identity, editor drafts, typed conflict outcomes, caches and refetch ownership remain with their hooks. Material e2e setup reads and response waits use canonical POST operation bindings.

Access-token inventory, creation, rotation, revocation and personal administrator-token selection call the canonical `token.*` methods through `client.operations` with complete input objects. Their existing secret display/dismiss and administrator-admission UI behavior remains unchanged.

Gateway settings samples product diagnostics through `client.operations['diagnostics.app']({})`; account and chat discovery continue to avoid setup probes. Web Portability retains binary archive uploads and downloads through the existing stream bindings.

Gateway account rows clear cached quota while pending or logged out, including late quota responses. The shared account and quota projections are covered by `src/screens/settings/provider-subscription-quota.test.ts`; logged-in observations retain their supplied values and timestamps.

App update administration displays separate operational readiness observations and the prepared approval summary before maintenance consent. Missing retained summary evidence requires new preparation; a status read cannot fabricate approval evidence. Execution-host readiness displays observation age and its stored-observation limitation.

Account membership controls permit every active member to invite, revoke, remove non-owner members and transfer ownership, subject to current server Policy and conflicts. Every invitation grants full membership; there is no access-tier selector. Actual owner identity keeps transfer-before-owner-leave controls separate from operation eligibility. Administrator-only access remains visibly separate from actual membership. Remove and Transfer confirmation belongs to one exact Workspace/member pair. Switching the selected Workspace closes the old confirmation, including when both Workspaces contain the same member.

Workspace Knowledge uses knowledge.notebook.list/create/update/delete over complete OKF pages; title/body editing preserves other front matter and unchanged body bytes. Editing keeps the selected published notebook revision in each local draft. A background list refresh does not replace that base. Create/update/delete commands and exact unknown-outcome retries retain that revision and their original request identity. A UI mutation response never replaces an authoritative list refresh.

The Knowledge and Notebook editors offer one page-state selector bound to the governed `openkit_status` lifecycle: draft, active, archived and superseded. `invalid` and `deleted` are omitted because they name a rejected or suppressed record rather than an ordinary authoring intent. A selected state writes `openkit_status` together with its required standard `status` projection, an unrecognized current state shows no selection, and the row shows the current state. The change publishes through the same fixed-base `knowledge.notebook.update` command and Core Client as a title or body edit, so schema, Source and permission authority stay native. Archive is the non-destructive path the owning specification prefers over removal.

Proposal preview reads each Page lifecycle from the complete candidate bytes in its paged diff and marks draft Pages as excluded from ordinary retrieval.

Notebook history reads published revisions and exact page differences for the selected Workspace. A truncated diff is visibly marked; users can select fewer displayed pages to request a complete restore preview. Prepare restore shows the normalized bytes and selected removals before explicit confirmation; a truncated result cannot enable confirmation. Restore creates a new revision at the displayed base and retains intervening history. An unknown result retries the same command identity and selection. Workspace changes discard local history choices and prevent late responses from displaying another Workspace's content; current permissions remain enforced by the server.

Knowledge Review actions submit the exact saved proposal digest and base/candidate commits from the attention source. Confirmed removal submits the displayed list revision, exact path and canonical page digest without rebuilding the deleted page bytes; the browser does not infer Git identities.

Vitest uses the shared [per-run temporary-directory setup](../../tests/support/vitest-global-setup.mjs), which contains worker temporary files and removes them at normal success or failure teardown.

### Shared MCP configuration

Settings **Shared MCP** projects the current administrator-only Server catalog through typed operations. New HTTP or stdio configurations start disabled. Immutable version staging and selection, explicit tool/schema policy, exact Vault grant binding replacement and retained-history removal use the catalog and binding revisions from the current read. Configuration editing makes no upstream connection; material entry and grant administration remain in Vault. A conflict keeps the draft, unknown outcomes require explicit current-state reload, and current denial hides cached configuration. Workspace Catalog has a separate redacted shared-supply panel; its disable/restore affects only that Workspace and explains retained same-id local collisions. The panel never edits Server configuration. Focused checks are `src/screens/settings/SharedMcpScreen.test.tsx` and `src/screens/workspace/SharedMcpPanel.test.tsx` through the installed Vitest command with one worker.

The Shared MCP settings preview invokes `administration.mcp-discovery-preview` only after an explicit click, for an exact retained version and current catalog/binding revisions. An empty allowlist can create inactive configuration without a binding. Temporary grants are entered as existing IDs, slots and sinks, validated before mutation admission, and never saved by discovery. The observation shows a timestamp and tool metadata; it does not enable supply or permit a later call. Changing context or account discards it. Failures require inspection before another invocation; a configuration reread does not prove cleanup. Any new request is deliberate, and discovery is never automatically retried. Focused checks are `src/screens/settings/McpDiscoveryPreview.test.tsx` and `SharedMcpScreen.test.tsx`.

Workspace Vault includes `VaultGrantRequestsPanel` for supported non-secret requests, exact review, deny/withdraw and separate grant issue on a visible Thread. It shows requested bounds, actual grant identity, deciding actor and delivery/claim state. `ServerVaultSecretsPanel` uses existing Server shared-MCP create/rotate/grant/narrow/revoke operations from the Vault backend screen and displays filtered plan, resolution and receipt lineage. Request forms validate exact non-secret terms before creating mutation variables and clear rejected fields with fixed safe text. Material stays in transient input/ref credential exposure, clears after each attempt or authority loss, and never enters TanStack variables, responses, caches or browser persistence. Catalog configuration and explicit credential binding stay in their own controls. Refresh after an unknown response reads current facts and never replays a mutation.

The conversation Item projection renders source-bound continuation summaries with their text, covered Item count and inspectable exact source endpoints. The history remains available through its existing Thread. A summary is a view of model continuity and does not remove original Items.

The live Channels settings surface uses the shared channel operation family for one-use account pairing, revocation, and current-authority delivery observations. It disables mutations while disconnected, keeps the challenge only in transient component state, and offers retry only for an exact definite no-send attempt. Unknown delivery directs the user to the source request. When Discord is configured and the user is paired, each current notification shows a ready-to-copy private inspection command using its admitted source identifiers, including when outbound sending is unavailable. Showing the command makes no send or response call. The retired multi-adapter fixture is removed.

The account transition owner clears the Channels query and mutation prefix before new account admission. This removes prior-user bindings, private notification routes and transient pairing results instead of showing them from a fresh or stale cache.

Conversation read state uses `ThreadReadReceipts.tsx` and the current authenticated Thread operations. `ItemView` attaches display observation to message bodies while preserving assistant Markdown. Completed visible bodies in a foreground document advance only their Item identities; prefetch and offscreen rendering remain reads. Explicit **Mark read** records all current eligible replies. The Sidebar shows the server unread count separately from work and attention status. Read or write errors expose retry, with no optimistic all-read state. Receipt data belongs to the User database, not the Workspace export. The [Web receipt owner](legacy:docs/specs/20260628-web_product_surface_projection.md#user-owned-read-receipts) defines the accepted behavior.

Knowledge Manager answers show returned citations with owner-checked links to current full page content. Failed page refetches withhold those links even when cached entries remain. Add knowledge can retain an explicitly selected registered Source and its captured digest. The picker accepts only Sources owned by the selected Workspace with a captured digest; a new Source-linked save waits for catalog refresh and requires the selected exact reference to remain available. An uncertain command retries its original Source reference and request identity through current server admission. Source selection stays in its Workspace draft; matching text does not create a relationship. Source listing, detail, registration replay and linked saves retain current source audience checks. Selecting a private-origin Source does not authorize shared Workspace publication; its owner may use it in the owner-only personal Workspace.

New API-key Provider profiles allocate one canonical Vault reference through the browser-safe Protocol codec. The form retains that candidate across a failed create retry and stores it in the authored Provider file; reads and key rotation use the recorded reference.

The Web end-to-end suite runs with one worker to keep the shared development machine within its test resource bound. The root test:e2e:web command builds and runs the complete suite.

The local Web E2E simulator image fixture reuses its recorded Artifact identity for the same request and allocates canonical ar UUIDv7 only for a new settlement.

Catalog Skill pin, candidate decision and default-version selection commands retain the exact observed pin or current digest together with the catalog revision. The native catalog owner checks those values before changing a pointer; a refreshed view does not authorize a stale selection.

The Notebook history panel offers one-page editing from a complete current-authorized diff. The Page text/Markdown editor preserves exact current text, previews current-to-edited bytes, and submits a fixed-base `knowledge.notebook.update` command through the composed Core Client. Page and summary limits are 2 MiB and 4 KiB in UTF-8, with no clipping. An unknown result keeps only the saved request available for retry; a conflict needs explicit current-history inspection before another edit. Workspace changes, unavailable history and direct access denial hide the editor and its bytes. Publication refreshes Knowledge, indexes, attention and history; native OKF, Source and schema validation remain authoritative.

ZIP Artifacts expose an explicit Extract ZIP as folder action beside their original download. The panel shows bounded inventory pages and extraction status. ZIP import alone does not extract. Failed current reads hide cached names, and failed or uncertain processing retains a retry against the same original. `src/screens/artifacts/ZipFolderPanel.test.tsx` covers explicit choice, source identity and unavailable states.

Conversation file selections remain client drafts in Composer state and retained submission mutation variables. Attach and remove have no server effect. Send hashes exact originals in sequential bounded slices, first reconciles the same canonical conversation command through JSON, and transfers bytes only when a fresh command requires them. Failed or uncertain sends retain the same File objects and request identity. Accepted files belong to the receiving Turn and create no Workspace Artifact. Existing Artifact chips retain exact-version reference semantics.

Catalog Skill history reads exact retained provenance and file inventory, previews valid UTF-8 or downloads exact file bytes, compares versions, and checks the original source for updates. Binary or invalid UTF-8 content has no repaired text preview. Removal retains history and blocks future selection; permanent version-byte deletion has an explicit confirmation and remains subject to Core retention checks. A submitting actor with current write access or an authorized configuration owner can withdraw a proposed update. All commands use the observed catalog revision and selected Workspace.

Skill history hides retained versions, file previews, downloads and comparisons when the current read fails. Removal and byte deletion disable another attempt after an error and offer read-only inspection; a lost or invalid response is an unknown result. Inventory comparisons show each file path, size and digest. Published Skill history and source-check are not the local or Git source-import UI. That source-acquisition UI is absent. No exact issue is open for it.

Provider account login screens call the shared canonical `provider-subscription.login-start` and `provider-subscription.login-cancel` operations without local aliases.

### Exact Review feedback and candidate use

The Artifact Review uses the exact Material proposal base for optional Markdown/plain-text range feedback. Select the original source range, inspect its revision, digest and text, and submit it with the existing whole-revision decision. Binary candidates show their recorded original metadata and exact-version download rather than a text diff. Select candidate records your exact choice and optional reason without accepting or starting work. Use in next Turn opens the source conversation with the exact candidate in its draft; Send is still explicit. An unavailable or changed candidate cannot substitute a newer version. Existing uncertain message submissions retain their original draft and must finish before another candidate handoff. The [Work Resource owner](legacy:docs/specs/20260713-work_resource_interaction_model.md#grounded-feedback-and-candidate-choice) defines authority and outcomes.

The user Credentials settings page projects one `credential.list` across Token, AuthSession, Discord pairing, Worker run and administrator-visible NanoHost rows. Each revocation uses its exact kind and non-secret id; live runs retain the original ending/cleanup state. Existing token issue/rotate controls and administrator screen probes require the current `canManageServerCredentials` observation. Both account transitions and successful changes clear or refresh the existing settings query.
