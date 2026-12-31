# Providers

This directory turns standing Provider documents into the providers that this server can use. Editing files under `config/providers/` does not update the registry. `../llm/` sends the requests.

- `../config/providers-loader.ts` exports the Provider profile types and `ProviderProfileSchema`. `../config/config-kind-descriptors.ts` validates a Provider document. `../config/runtime-config.ts` adds model-catalog metadata and rebuilds the registry from those documents.
- `registry.ts` is the only list of configured providers. Do not add a second one.
- `profile-capabilities.ts` says what a kind of provider can do and whether it needs a credential. The kind of a gateway is `llm-gateway`. A stored file with the old word `gateway` is still read, and a new file with it is refused.
- `llm-config.ts` gives `../llm/` the endpoint, the models and the credential of one configured provider, plus non-secret live profile authority checks. It never falls back to another provider with a similar name.
- `vault-credential-resolver.ts` finds the credential that a profile names, in the Vault or in the environment variable that it names, and nowhere else. A provider can use only a secret of the server, not one of a person or a Workspace. Each use is recorded with its actor and its call; asking whether a key exists or whether a reference remains authorized during a running stream reads no secret, caches nothing, and records no use. The file also withdraws the key of a provider whose profile is deleted.
- `diagnostics.ts` explains why a provider is not ready.

No secret goes into a file, an event, a diagnostic or a log.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/providers src/config/shipped-templates.test.ts` and the tests of the Gateway that you touched. `src/config/shipped-templates.test.ts` builds the Provider registry from the configuration documents.
