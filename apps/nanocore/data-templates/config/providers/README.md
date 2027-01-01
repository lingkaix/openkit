# Provider Templates

A new Data Root creates `config/providers/` and uses the active templates to initialize Server Provider revisions in Core SQLite. `apps/nanocore/src/config/fresh-core-defaults.ts` loads them and gives each API-key profile a new Vault reference. `apps/nanocore/src/storage/boot-preparation.ts` writes the revisions. The `vault://provider_*` values here are only placeholders. A later change here never changes a Data Root that already has Server configuration revisions. Editing files under `config/providers/` does not change the active Providers.

Active templates: `anthropic-worker-direct` (the name is old; no Worker contacts the provider directly), `google-gemini-default`, `openai-default`, `openrouter-default` and `xai-grok-default`. A provider works only after an operator stored its key in the Vault. Without the key, its models are not available and the start still succeeds.

Startup leaves these three templates out. They are not copied into the Data Root and they have no `.example` suffix:

- `openai-compatible-custom`: an endpoint that OpenAI clients can use. An operator authors the address, the model and its real context size in standing Provider configuration.
- `openai-flagship`: more models for the OpenAI profile, with their metadata. Merge its `models` and `modelMetadata` into the existing `openai` profile; do not publish a second profile with the same ID.
- `openai-codex-subscription`: sample model IDs for a ChatGPT subscription. An operator adds that profile through standing Provider configuration, not by renaming this file. Set `kind` to `oauth` and `credentialSource.kind` to `subscription`, and set `subscriptionProviderId` and `accountSlotId` (`packages/config-schema/src/config-kinds.ts`). The setup steps are in `skills/openkit-ops/references/nanocore-data-root-config.en.md`. OpenKit caps subscription context at 256000 tokens.

## Logical models

`../gateway.jsonc` ships four logical models: `pro`, `core`, `flash` and `lite`, each with `"routes": "preset"`; `core` is the default and `lite` names new Threads. Their ordered model lists live in `../model-presets.jsonc`, which OpenKit supplies once on a fresh Data Root and which an administrator can edit and reload. OpenKit expands each preset tier on read from the official providers you connected, without writing routes back to disk or warning about providers you did not connect. An administrator can edit `../model-presets.jsonc`, replace `"routes": "preset"` with an authored list, or add other models, and `src/config/shipped-templates.test.ts` checks that each compaction threshold fits every preset tier model. Custom and local providers never enter preset tiers automatically; choose their models in a route list.

The subscription alone supplies all four tiers. To use an additional model such as GPT-6 Astra, add a logical model with one route.

```jsonc
{
  "id": "gpt-6-astra",
  "displayName": "GPT-6 Astra",
  "contextManagement": [{ "type": "compaction", "compactThreshold": 128000 }],
  "routes": [
    {
      "id": "codex-astra",
      "providerProfileId": "openai_codex",
      "providerModel": "openai-codex/gpt-6-astra"
    }
  ]
}
```

The threshold and the output limit together must fit into the context of the model. Costs in the metadata are standard rates per million tokens without surcharges, and a subscription does not charge them. The pinned pi-ai Codex catalog lists the subscription models. The OpenAI API models come from the snapshot in `packages/models-dev-catalog/snapshots/`. A model that is not in it belongs in [`model-catalog.jsonc`](../../../../../skills/openkit-ops/references/nanocore-data-root-config.en.md#model-not-in-modelsdev).
