---
name: openkit-actions
description: Search, describe and invoke the current OpenKit Worker's admitted Actions from scripts during this Turn. Use when a task needs repeatable access to an installed Action.
---

# OpenKit Actions

Run the installed script from this Skill directory. Pass one JSON object on standard input and read one JSON response.

```sh
printf '%s\n' '{"query":"feedback","limit":5}' | node scripts/actions.mjs list
```

1. Pick a visible entry by purpose. Pass only its `key`, `version` and `bindingRevision` to `node scripts/actions.mjs describe`.
2. Keep those three values unchanged. Add `arguments` matching the described schema. Use `read` for an authorized read Action and `call` for an authorized change after confirming its effect and any required approval in OpenKit. Request each page explicitly when reading paginated data; never invent or follow a full URL returned by the outside system.
3. Use only a successful response's `result`. A read with `incomplete: true` returned partial data; mark your report incomplete instead of presenting it as complete. A write with `resultOmitted: true` succeeded without storing an oversized payload; a write with `destinationObservation: "http-202-accepted"` was accepted without confirmed completion. A nonzero exit with `unavailable` means the current selection or request could not be used. If the outcome is `unknown`, inspect the original request in OpenKit before any new call. Never replay a change automatically.

A nonzero exit with `pending-approval` means OpenKit asked a person and the Action has not run. Report the pending `requestId` and follow `nextStep`. Do not retry. A read request ends with this Turn. A write request may outlive a successful Turn. Failure or cancellation ends either request.

Do not supply credentials, caller identity or a destination. A saved copy has no Turn binding.
