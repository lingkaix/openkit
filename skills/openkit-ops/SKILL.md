---
name: openkit-ops
description: Install, configure, inspect, upgrade and recover OpenKit deployments using an Agent's authorized host tools. Use for prerequisites, NanoCore and Web deployment, provider/model configuration, data-root maintenance, backups, stopped-server access recovery, and diagnosing a deployment that cannot answer. Includes separately scoped installed NanoHost release replacement; App updates never maintain NanoHost. Includes the administrator CLI for running-product configuration, diagnostics, secret-safe issuance and local-file archives. Ordinary product work uses remote MCP or Web.
---

# OpenKit Operations

Resolve references relative to this installed Skill directory. The package includes the bounded administrator CLI and guidance for your existing host tools; it supplies no SSH permission, credential, privileged shell, running Agent or NanoHost access.

## Work From The Requested Effect

1. Identify the user's target deployment, requested change and current authority. Reuse existing authorization; ask only for a missing decision or effect permission.
2. Inspect current identity and the smallest relevant state before modifying it. Keep credentials in protected files or established stores, never prompts, command arguments, logs or reports.
3. Load the relevant reference below. Use public NanoCore operations when the service is available; use separately authorized host tools for installation, process replacement and offline recovery.
4. Perform the smallest owned operation, preserving data, credentials and unrelated services. Before an App update, verify and replace the target release's helper, then observe `app-update.preflight` and present the complete prepared approval summary. Do not manufacture consent or compatibility. An App update replaces NanoCore and Web; NanoHost maintenance is separate work. A v0.2.0-rc.8 installation does not upgrade in place to RC9; follow [From RC8 to RC9](references/nanocore-operations.en.md#from-rc8-to-rc9).
5. Verify the actual result and retain the deciding non-secret evidence. A running container, successful HTTP request or submitted task does not prove completed user work. Unknown outcomes require inspection before retry.

Use remote MCP or Web for ordinary product discovery and durable work; use the bundled administrator CLI for authorized online administration. An internal Agent without the required host tools delegates through an authorized capability or reports that capability unavailable; do not add tools or bypass containment to make an instruction executable.

## Load One Reference

- [Getting started](references/getting-started.en.md): choose a release/source installation, establish prerequisites and verify the first real task.
- [Deployment modes](references/nanocore-deployment-modes.en.md): NanoCore local/server modes, App images, initial NanoHost setup, its accepted OpenShell Supervisor registry bootstrap dependency, and stopped-server credential recovery.
- [Configuration](references/nanocore-data-root-config.en.md): authored JSONC scopes, Providers, model metadata, Agent defaults, Vault references and revision-checked reload.
- [Operations](references/nanocore-operations.en.md): inspect health, update the App, prepare and reuse Worker environments, preserve whole execution volumes, back up, diagnose and recover. For an HTTPS-only App update, load [Update through HTTPS only](references/nanocore-operations.en.md#update-through-https-only). For a NanoHost upgrade or installed release replacement, load [Replace an installed NanoHost release](references/nanocore-operations.en.md#replace-an-installed-nanohost-release) and guide an external Agent with authorized host tools through its separate maintenance procedure.
- [Outside systems](references/outside-systems.en.md): author a proposed HTTP-OpenAPI outside system definition without contacting the system, review Core's compiled summary, hand it to a Server administrator for activation in Web or CLI, and verify a read. After an interruption, keep the request ID and follow the recovery instructions. Never infer a request outcome from current settings or send a write again automatically.
- [Product use](references/using-openkit.en.md): delegate bounded work, use human decisions and inspect outputs through Web or remote MCP.
- [Your own channel program](references/channel-program.en.md): connect a chat system that OpenKit does not support, with a small program over HTTP. The page holds the complete protocol and a runnable example.
- [Container-dependent tests](references/sandbox-container-tests.en.md): place container effects outside Worker sandboxes.

English references are canonical. Load a corresponding translated reference only when present. Do not load the entire corpus before a task.

## Administrator CLI

Use `openkit --help`, `openkit help [command]`, or a command's `--help` for local JSON guidance without an endpoint, credential, stdin input or network request. Search returns operation ids and one-line summaries; describe returns a compact input contract with required fields, value kinds and constraints. Add `--schema` only when you need the full shared JSON schemas. Discovery terms select existing operations; always call their canonical operation id. Use `openkit models catalog --input -` to import `models.dev` or local-file model facts without sending Core credentials upstream: first run preview with `{"mode":"preview","source":{"kind":"models.dev"},"select":{"providers":{"anthropic":["claude-sonnet-4-6"]}}}` (add `"target":{"providerId":"<id>","addModels":true}` only when adding an unlisted model to one Provider profile), inspect `diff`, `affectedProfiles` and `maskedOverrides`, then confirm by passing `{"mode":"apply","expected":<preview.data.expected unchanged>}`.

Resolve `scripts/openkit` from this installed directory and use Node.js 24 or 26. Before networked doctor or authenticated calls, select the exact endpoint and a currently usable administrator credential. Read [connection and credential procedures](references/nanocore-deployment-modes.en.md#administrator-cli-and-remote-mcp-access), then run doctor, search, describe and one bounded call. Read [archive and issuance procedures](references/nanocore-operations.en.md#administrator-cli-secret-and-archive-delivery) before transferring files or one-time secrets. The CLI grants no host access and never replaces separately authorized bootstrap, stopped-server recovery or process replacement.

For an administrator-issued named Workspace Token, follow [named member connection](references/nanocore-deployment-modes.en.md#connect-with-a-named-workspace-token). Append `--credential <name>` on every authenticated member call. Verify `caller.read` first. A missing slot or server denial does not authorize administrator fallback.
