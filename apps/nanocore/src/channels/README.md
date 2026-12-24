# Outside Channels

This directory lets a person see and answer their waiting requests in Discord. [Communication](../../../../docs/core/communication.md) has the promises.

## A message from Discord

`../discord-interaction-routes.ts` serves `/api/channels/discord/interactions`. `discord-interaction.ts` checks the signature, the time and the application of the exact body. Only a private message to the bot can carry a command. Discord needs an answer within three seconds; Core answers after two that the work goes on, and does not stop or repeat it.

`discord-command.ts` holds the definition of the command `/openkit`; an operator registers it at Discord:

- `pair` connects the Discord account to the person, with a challenge that the App shows once.
- `inspect` shows the complete request to the person who is responsible for it, and gives a disclosure token that expires.
- `answer` and `deny` need that token. An answer is JSON, for example `{"color":["blue"]}`.
- `approve` only links to the App. A person gives a permission only there.

`discord-storage.ts` stores pairings, challenges and disclosures; challenges and tokens only as digests. A pairing gives no right by itself, and a withdrawn credential ends it. `discord-owner.ts` stores each message before it has an effect. A repeat never runs again and never shows protected content again; when the first result is not known, the answer says so.

## A message to Discord

`discord-rest.ts` sends a private message with a fixed text and a link to the App. It checks the recipient again directly before that. When Discord does not confirm the message, its delivery is unknown, and Core does not send it again. [Notifications](../notifications/README.md) decide when to send one.

## Code without a use

No production code uses `discord-guild-gateway.ts`, `discord-group-mention.ts` and `discord-publication-intent.ts`. They were written for mentions of the bot in a Discord server.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/channels src/discord-interaction-routes.test.ts src/contract/discord-speaks-only-for-its-paired-person.test.ts
```

The tests contact no Discord server.
