---
status: Accepted
---
# Outside Systems

Use this reference to author a proposed HTTP-OpenAPI outside system definition from vendor documentation without contacting the system, and to review, turn on, and inspect outside systems in Web or through the administrator CLI.

## Choose The Right Integration Path

OpenKit supports three ways to connect an outside system. All three end in the same Action list and Policy checks:

- **Remote MCP server**: register the vendor's HTTPS MCP endpoint through the MCP catalog when the system already provides an MCP server.
- **Outside system definition (`http-openapi`)**: write a declarative JSON definition when the system has an ordinary HTTPS JSON or form HTTP interface with no secret or a single header secret. No custom code runs inside OpenKit.
- **Hosted MCP server**: write and host a separate MCP server and register its HTTPS endpoint when the system needs custom request signing, multi-step handshakes, OAuth token exchange, binary streams, or non-JSON protocols (for example, an external service that requires per-request timestamps, trace numbers, and custom signatures).

## Author A Proposed Definition (Agents And Small Models)

An ordinary signed-in person or their `/mcp` agent can write and check a proposed definition without administrator rights. Checking never stores data, contacts the outside system, or grants access.

### Proposal Document Shape

Write one JSON object containing `entryId`, `endpoint`, and `declaration`:

```json
{
  "entryId": "issue-tracker",
  "endpoint": "https://api.example.com",
  "declaration": {
    "kind": "http-openapi",
    "authentication": {
      "kind": "header",
      "headerName": "Authorization",
      "scheme": "bearer"
    },
    "connectionFields": [
      {
        "name": "orgSlug",
        "required": true,
        "maxLength": 64,
        "description": "Organization slug in the vendor URL."
      }
    ],
    "actions": [
      {
        "id": "list_issues",
        "purpose": "List one page of open issues. Pass nextCursor from the previous reply into cursor; paging stops when nextCursor is absent.",
        "effect": "read",
        "objectType": "issue",
        "targets": ["orgSlug", "repo"],
        "dataClass": "workspace",
        "openapi": {
          "method": "GET",
          "path": "/orgs/{org}/repos/{repo}/issues",
          "parameters": [
            {
              "name": "org",
              "in": "path",
              "required": true,
              "schema": { "connectionField": "orgSlug" }
            },
            {
              "name": "repo",
              "in": "path",
              "required": true,
              "schema": { "type": "string", "maxLength": 100 }
            },
            {
              "name": "state",
              "in": "query",
              "required": true,
              "schema": { "const": "open" }
            },
            {
              "name": "cursor",
              "in": "query",
              "required": false,
              "schema": { "type": "string", "maxLength": 256 }
            },
            {
              "name": "X-Api-Version",
              "in": "header",
              "required": true,
              "schema": { "const": "2026-01" }
            }
          ],
          "response": {
            "successStatus": [200],
            "schema": {
              "type": "object",
              "properties": {
                "items": {
                  "type": "array",
                  "maxItems": 50,
                  "items": {
                    "type": "object",
                    "properties": {
                      "id": { "type": "string", "maxLength": 64 },
                      "title": { "type": "string", "maxLength": 256 }
                    },
                    "required": ["id", "title"],
                    "additionalProperties": false
                  }
                },
                "nextCursor": { "type": "string", "maxLength": 256 }
              },
              "required": ["items"],
              "additionalProperties": false
            }
          }
        }
      },
      {
        "id": "create_issue",
        "purpose": "Create one issue in the repository.",
        "effect": "write",
        "objectType": "issue",
        "targets": ["orgSlug", "repo", "title"],
        "dataClass": "workspace",
        "openapi": {
          "method": "POST",
          "path": "/orgs/{org}/repos/{repo}/issues",
          "parameters": [
            {
              "name": "org",
              "in": "path",
              "required": true,
              "schema": { "connectionField": "orgSlug" }
            },
            {
              "name": "repo",
              "in": "path",
              "required": true,
              "schema": { "type": "string", "maxLength": 100 }
            },
            {
              "name": "X-Api-Version",
              "in": "header",
              "required": true,
              "schema": { "const": "2026-01" }
            }
          ],
          "requestBody": {
            "contentType": "application/json",
            "schema": {
              "type": "object",
              "properties": {
                "title": { "type": "string", "maxLength": 200 },
                "body": { "type": "string", "maxLength": 4000 }
              },
              "required": ["title"],
              "additionalProperties": false
            }
          },
          "conditionalWrite": {
            "kind": "header",
            "name": "If-Match",
            "inputField": "ifMatch"
          },
          "response": {
            "successStatus": [201],
            "schema": {
              "type": "object",
              "properties": {
                "id": { "type": "string", "maxLength": 64 }
              },
              "required": ["id"],
              "additionalProperties": false
            }
          }
        }
      }
    ]
  }
}
```

### Strict Rules That Core Enforces

Follow every rule below so `action.connector-check` accepts the definition on the first try:

1. **Identity and destination**:
   - `entryId`: lowercase slug matching `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$` (max 128 chars).
   - `endpoint`: credential-free public `https://` origin with no path, query, fragment, userinfo, loopback, or private IP address.
2. **Authentication (closed list)**:
   - `{ "kind": "none" }` when no secret is used.
   - `{ "kind": "header", "headerName": "Authorization", "scheme": "bearer" }` for Bearer tokens.
   - `{ "kind": "header", "headerName": "<Header-Name>", "scheme": "raw" }` for a single non-reserved header secret (never `Host`, `Cookie`, `Content-Type`, `Proxy-Authorization`, or `X-Forwarded-*`).
   - Never put a secret or token anywhere in the definition, endpoint, headers, constants, or purpose text. Never contact the outside system to test a token while authoring.
3. **Actions and safety**:
   - `id`: unique snake-case identifier matching `^[a-z][a-z0-9_]{0,63}$`.
   - `purpose`: trimmed plain-language summary (1–512 chars). Core shows this to the administrator explicitly labeled as untrusted author text.
   - `effect`: `"read"` or `"write"`. Mark an Action `"write"` whenever it changes external state, sends messages, starts a billed job, or when the vendor documentation is unclear.
   - `objectType`: single identifier naming the business object (for example `issue`, `zone`, `order`).
   - `targets`: 1–8 non-empty names identifying required caller inputs, `connectionFields`, or constants that name what the call acts on.
   - `dataClass`: `"workspace"` (default) or `"public"`.
4. **OpenAPI request rules**:
   - `method`: `"GET"`, `"POST"`, `"PUT"`, `"PATCH"`, or `"DELETE"`. `GET` and `DELETE` cannot declare `requestBody`.
   - `path`: clean relative path starting with `/` (no `?`, `#`, `..`, backslash, or whitespace). Every `{placeholder}` must have a matching `in: "path"`, `required: true` parameter.
   - `parameters` (`in`: `"path" | "query" | "header"`):
     - Header parameters must be either `{ "connectionField": "<declaredName>" }` or a fixed interface version header whose name ends in `version` (case-insensitive, such as `X-GitHub-Api-Version`, `Notion-Version`, or `Connect-Protocol-Version`) with `{ "const": "<value>" }` matching `^[A-Za-z0-9._-]{1,64}$`. All other constant headers are refused.
     - Optional query parameters are omitted by Core when not supplied by the caller.
   - `requestBody` (optional for `POST`, `PUT`, `PATCH`): `contentType` is `"application/json"` or `"application/x-www-form-urlencoded"` (form bodies allow flat scalar fields only). Use `{ "const": ... }` for fixed request values and `{ "connectionField": "<name>" }` for account/tenant values supplied at activation; Core injects them and refuses callers who try to pass those names.
   - `conditionalWrite` (optional on `"write"` Actions only): `{ "kind": "header", "name": "If-Match" | "If-None-Match" | "If-Unmodified-Since", "inputField": "<callerFieldName>" }` or `{ "kind": "body-field", "field": "<declaredBodyField>" }`.
5. **Response and strict JSON Schema subset**:
   - `successStatus` under `response`: 1–8 HTTP 2xx status codes (for example `[200]` or `[201]`).
   - Either set `"emptyBody": true` (with no `schema` and no `successRule`, for example HTTP 202/204 replies), OR provide a `schema` object under `response`. Core strips every undeclared field recursively before returning data.
   - For GraphQL or JSON APIs that return HTTP 200 with an `errors` list, add `"successRule": { "kind": "absent-or-empty-array", "field": "errors" }`. Core checks `successRule` on the full bounded reply before stripping undeclared fields.
   - Every schema node must use only the strict subset:
     - `string`: requires positive `maxLength` (up to 65536); optional `enum`, `const`, `description`.
     - `number` or `integer`: requires finite `minimum` and `maximum` (`minimum <= maximum`); optional `const`, `description`.
     - `boolean`: optional `const`, `description`.
     - `array`: requires positive `maxItems` (up to 10000) and `items`; optional `description`.
     - `object`: requires `properties`; optional `required`, `additionalProperties: false`, `description`.
     - Fixed values: `{ "const": <string|number|boolean> }`. Connection values: `{ "connectionField": "<name>" }`.
     - Do not use `$ref`, `oneOf`, `anyOf`, `allOf`, `format`, `pattern`, `default`, `nullable`, or unknown properties.
   - For cursor or page-number pagination, expose the page or cursor as an ordinary optional input and return the next cursor in the response `schema`; explain both and the stop condition in `purpose`. Never accept a complete next-page URL from the outside system.

### Check And Hand Off To An Administrator

1. Run `action.connector-check` through `/mcp` (or `openkit ops call action.connector-check --input -`) with `{ "workspaceId": "<workspace-id>", "entryId": "...", "endpoint": "https://...", "declaration": { ... } }`.
2. Read the compiled summary, `proposalDigest`, and `actions` (writes listed first). Fix any validation errors and re-run `action.connector-check` until clean.
3. Save the exact checked `{ "entryId", "endpoint", "declaration" }` JSON document as an immutable Workspace Artifact (`artifact.import-inline` or `artifact.version-commit`).
4. Give the administrator the Web review link `/settings/outside-systems?workspaceId=<workspace-id>&artifactId=<artifact-id>&version=<version>` and note the `proposalDigest`. If the administrator cannot read that Workspace, give them the exact JSON file so they can upload it directly on the page. Never ask the person to send a secret through chat or store it in the proposal document.

## Review And Turn On In Web

Deployment administrators open **Settings → Administration → Outside systems** (`/settings/outside-systems`):

1. Open the Artifact link, upload the proposal JSON file, or paste the proposal JSON, then select **Check proposal**. Checking runs inside OpenKit without contacting the outside system.
2. Review what OpenKit compiled:
   - Compare the exact HTTPS address against an independent vendor source before entering any secret.
   - Review every write Action first, then every read Action: HTTP method, resolved URL template, targets, fixed constants, connection fields, caller inputs, expected statuses, and secret placement.
   - Treat the author's purpose and business object labels as unverified author text.
   - Inspect any differences from an existing version (including constant-only changes) and any declared version headers.
   - If Policy restrictions hold the switch (`selectionHeld`), turning on is blocked until the Policy owner updates or confirms the holding rules.
3. Confirm the destination address, read semantics, and any version headers; choose the target Workspaces, **Who may use this system** (`People and their agents` and, when explicitly needed, `Workers` — even on secretless systems), account label, connection ID, and connection fields; enter the secret directly into the password field (or pick an existing Server Vault secret).
4. Select **Turn on outside system**. The page runs each visible step separately:
   1. Save definition version (`administration.connector-stage`) — leaves any active connection untouched.
   2. Store secret in Server Vault (`vault.server-mcp-secret-create`) — skipped when authentication is `none` or an existing secret is chosen.
   3. Create destination-bound permission(s) (`vault.server-mcp-grant-create`) — skipped when authentication is `none`. People and Workers receive separate permissions with separate request IDs pinned to the reviewed secret version; if either reply is lost, selection stays blocked until resolved.
   4. Turn on connection (`administration.connector-select`) — enables the reviewed version for the chosen audiences and Workspaces. Turning on connects the system; Policy still decides each use, and a Worker also needs the system confirmed in its Base Agent setup.
5. If a reply is lost, earlier confirmed steps stay **Saved**. Select **Look again** to read current settings. A matching definition or connection cannot tell you who saved it. Follow [After an interruption](#after-an-interruption).
6. To supply the system to a Worker, open **Settings → Administration → Configuration**, select the Base Agent by name, review **Outside systems for \<Agent\>**, and select **Confirm these systems** (or **Confirm no systems**), then select **Save settings**. Unmarked `connectors` lists stay untouched on ordinary edits and supply nothing until explicitly confirmed with `openkit.agent-connectors.v1`. OpenKit checks the permissions of the Worker and the person it runs for on each call.
7. After turning on the system, use **Test one read Action** to find a read Action (`action.search`) and run one read (`action.read`) as your signed-in account. The page shows the request ID before sending; each deliberate read gets a fresh ID, a pending read links to the approval request without sending another call, partial responses stay marked **Incomplete result**, and a lost reply stays **Outcome unknown** with no automatic retry. Use **Inspect an installed system** (`administration.connector-inspect` / `administration.connector-disable`) to inspect an active version or turn it off for later calls.

## Review And Turn On By Command

Use the administrator CLI (`openkit`) with one JSON object on standard input. The CLI sends `requestId` in `x-openkit-request-id`. An error message can hide the ID, so keep the one printed before sending. Run one step at a time. Do not paste the whole example. Stop on a missing or unexpected answer. For each new write, create and keep a separate request ID before sending. Keep the Server, administrator, operation and exact non-secret input with it. Do not put a secret in arguments, shell history, files, logs or agent messages.

The example uses Bash, Node.js and `jq`. Prepare each input file without `requestId`. Use `openkit ops describe <operation> --schema` for the exact fields. Create a new request ID only for a new request. The first function in the example creates and prints it before `send` uses it. To repeat a request, use its saved ID and unchanged input. Do not create another ID.

```bash
new_id() {
  request_id=$(node -p 'crypto.randomUUID()') || return 1
  printf 'Request ID: %s\n' "$request_id"
}
send() {
  jq --arg id "$2" '.requestId = $id' | openkit ops call "$1" --input -
}

# 1. Zero-contact check (ordinary Workspace caller or administrator)
openkit ops describe action.connector-check
openkit ops call action.connector-check --input - < proposal-check-input.json

# 2. Compare the installed version and connection with the proposal. If revisions differ, review again.
openkit ops call administration.connector-list --input - <<'EOF'
{}
EOF
openkit ops call administration.connector-inspect --input - <<'EOF'
{"catalogScope":{"kind":"server"},"entryId":"issue-tracker"}
EOF

# 3. Stage the checked definition (pass expectedReadSet, expectedProposalDigest, proposedEndpoint)
openkit ops describe administration.connector-stage
new_id && send administration.connector-stage "$request_id" < stage-input.json

# 4. When authentication uses a header secret, store the secret via hidden stdin and create a Server Vault grant
#    Use connectorTarget with slot "secret", audience "people", authentication as staged and connection without grants or audiences. Omit destination.
openkit ops describe vault.server-mcp-secret-create
# Use the reviewed HTTPS origin. Run in a private terminal with tracing off.
new_id && (
  set +x
  IFS= read -rs -p 'Secret: ' material || exit 1
  printf '\n' >&2
  printf '%s' "$material" | jq -Rs '{material: ., destinations: ["https://api.example.test"]}' | send vault.server-mcp-secret-create "$request_id"
)
# In grant-input.json use the chosen referenceId and its reviewed currentVersion as connectorTarget.expectedVersion.
openkit ops describe vault.server-mcp-grant-create
new_id && send vault.server-mcp-grant-create "$request_id" < grant-input.json

# 5. Select the reviewed version and connection (pass expectedReadSet, expectedProposalDigest, confirmedVersionHeaders)
openkit ops describe administration.connector-select
new_id && send administration.connector-select "$request_id" < select-input.json

# 6. Verify visibility, describe authority, and run one tracked read as a person in a chosen Workspace
openkit ops call action.search --input - <<'EOF'
{"workspaceId":"<workspace-id>","query":"issue-tracker","limit":20}
EOF
openkit ops call action.describe --input - < describe-input.json
new_id && send action.read "$request_id" < read-input.json
```

Use `action.read` and `action.call` with a fresh `requestId` for each deliberate call (the CLI forwards the same ID in both the input and `x-openkit-request-id` and preserves it on the JSON envelope even when Core returns `409 approval_required` or another error). Inspect a lost answer or past Action passively through `audit.workspace-list` (starting with the Workspace and optional `turnId`, following `nextCursor` deliberately) instead of sending another Action call to check whether an earlier one ran. Keep decision status separate from execution outcome. Check the call status for the original request first (an admitted call can still be running with no finish record or observation yet): when `action.call` succeeded with `destinationObservation: "http-202-accepted"`, the outside system accepted the request without confirming completion; when `action.call` succeeded without a verified `destinationObservation`, OpenKit finished its part while completion outside OpenKit remains unconfirmed; and `resultOmitted: true` (`resultOmittedReason: "result_too_large"`) means the call succeeded without storing an oversized payload. When a pin is present on the Audit row, both the system version and binding revision are shown.

Keep the proposal digest and `readSet` from `action.connector-check`. The Policy write count is for display only. Stop if the set is withheld. Send it as `expectedReadSet` when staging. If the definition is already present, use the checked set to select it. Otherwise verify that staging returned the reviewed declaration digest and that its `readSet` still names the reviewed Policy revision. Use that committed set as `expectedReadSet` for selection. Select the exact connection, Workspaces and version you reviewed with the grant ID returned for that secret. On a conflict, start a new review.

## Replace A Saved Server Secret

In **Settings → Administration → Vault administration → Shared MCP secrets**, choose **Rotate** on the item you reviewed. Check its version. For each listed connection, compare the account, address, system version, authentication, Workspaces and audience with the replacement. Answer yes only if you know the new secret still reaches that same account. People and Workers have separate permissions. Enter the replacement privately and check the summary before you confirm **Save replacement**.

No answer means the account may have changed. Replacement keeps the secret reference but ends every unconfirmed permission for a general outside system, including permissions not yet bound to a connection. The page cannot confirm a permission without a verified connection. Earlier approvals and Policy exceptions no longer apply. Unrelated permissions do not change.

By command, read the active reference with `vault.server-mcp-reference-list`. Keep its `currentVersion` as the top-level `expectedVersion` of `vault.server-mcp-secret-rotate`. Pass `referenceId`, a new request ID and the replacement through private standard input. To preserve an exact permission, add one `{grantId, connectorTarget}` pair to `confirmedAccounts`. Use the complete original target for that permission without `expectedVersion` inside it. Check the grant reference and audience against the current connection and staged version. Omit `confirmedAccounts` to confirm none. Never infer the account from a name or a digest.

- On success, `endedConnectorGrantIds` lists the permissions ended by this replacement. An empty list means none ended. `null` means the list is not known. Check IDs without a verified connection against Vault administration. For a connection that needs permission again, open **Outside systems**, check the proposal, select the saved secret at its new version and confirm the exact connection. By command, issue a fresh grant per audience with `connectorTarget.expectedVersion` and select the connection with the returned grant IDs. Do not pass a secret version to selection.
- On `vault_version_conflict`, this request made no change. Review the reported `currentVersion` and the refreshed inventory. Decide again before entering a replacement. Do not silently use a newer version.
- After a lost reply, keep the request ID and stop. Do not send another replacement. Check Audit and the current inventory. Neither a later refusal nor the current version establishes what happened to the earlier request.

## After An Interruption

A lost reply leaves the outcome unknown. A read shows the current settings. A confirmed change may already have been replaced. A refused repeat tells you nothing about the first request. Do not repeat a confirmed step or start a replacement before you know the current state and have accounted for earlier effects.

### In Web

- Select **Look again** to read current settings without making a change. Where offered for saving a definition or turning on a connection, **Send the same again** sends exactly what you reviewed. The Server may return the original result or carry out the change now. After confirmation, check the current settings again.
- If an answer is missing for a secret or permission, stop. Do not send it again. For a secret, ask a Server administrator to find the event in `audit.server-list` by account, operation and time, then check **Settings → Administration → Vault administration**. A missing event does not prove the secret was never saved. A matching name does not prove which request created it.
- Select **Leave it** to leave the unfinished review. This neither cancels a request in flight nor undoes saved steps. Before continuing, verify the exact secret reference and active permission for this connection. If settings changed, review the current and proposed versions, address, account, connection fields, secret, permission and Workspaces again. Select **Check proposal** and confirm the new comparison.

### In the CLI

- Keep the request ID for authorized inspection. Read current settings with `administration.connector-inspect` and `action.connector-check`. For a definition, permission or connection, repeat only the corresponding `send` command with the saved ID and identical input, including the original revisions. Never repeat a permission request against a changed review. After confirmation, check current settings, the exact secret reference and the active permission again.
- Do not send a secret again. Have a Server administrator check `audit.server-list` by request ID, actor, operation and resource. List references with `vault.server-mcp-reference-list` and permissions with `vault.server-mcp-grant-list`, each with `{}` as input. If the input cannot be reproduced or the result remains uncertain, end the procedure. Stopping neither cancels a request nor undoes a saved change.

### Returning to the page
- **Page closed:** Reopening shows current settings only. It does not resume or repeat a request. Inspect the installed system and Vault administration. Check the identity and use of any remaining permission or secret before revoking it there. Do not revoke an item another connection needs. Begin a fresh review only after you have accounted for any outstanding effects.
