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
2. Keep those three values unchanged. Add `arguments` matching the described schema. Use `call` for an authorized change after confirming its effect and any required approval in OpenKit. No Action reads today: an App exports changes only, so the script answers `read` with that reason.
3. Use only a successful response's `result`. A nonzero exit with `unavailable` means the current selection or request could not be used. If the outcome is `unknown`, inspect the original effect in OpenKit before any new request. Never replay a change automatically.

Do not supply credentials, caller identity or a destination. A saved copy has no Turn binding.
