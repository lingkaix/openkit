# Provider Templates

Core copies these files into `config/providers/` of a new Data Root. On the way each `secretRef` gets a new Vault reference, so the `vault://provider_*` values here are only placeholders. A later change here never changes a file that exists.

Active templates: `anthropic-worker-direct` (the name is old; no Worker contacts the provider directly), `google-gemini-default`, `openai-default`, `openrouter-default` and `xai-grok-default`. A provider works only after an operator stored its key in the Vault. Without the key, its models are not available and the start still succeeds.

Core copies three files with the additional ending `.example`, so they are not loaded:

- `openai-compatible-custom`: an endpoint that OpenAI clients can use. Fill in the address, the model and its real context size.
- `openai-flagship`: more models for the OpenAI profile, with their metadata. Merge its `models` and `modelMetadata` into the existing `openai` profile; do not activate a second file with the same profile ID.
- `openai-codex-subscription`: the same models over a ChatGPT subscription. Replace `operator-selected-slot` with an existing account.

## Logical models

`../gateway.jsonc` ships four logical models: `free`, `flash`, `smart` and `pro`; `smart` is the default. An administrator can change them and add others. A request uses the first available route and then the others in their order. The file names the routes, and `src/config/shipped-templates.test.ts` checks that each compaction threshold leaves room for the largest answer of every route. `free` takes only text.

To use a model of an example file, add a logical model with one route:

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

The threshold and the output limit together must fit into the context of the model. Costs in the metadata are standard rates per million tokens without surcharges, and a subscription does not charge them. The IDs come from the snapshot in `packages/models-dev-catalog/snapshots/`; a model that is not in it belongs in [`model-catalog.jsonc`](../../../../../skills/openkit-ops/references/nanocore-data-root-config.en.md#model-not-in-modelsdev).
