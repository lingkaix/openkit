# OpenAPI Document

`app-api.openapi.json` is generated from the route catalog in `src/openapi.ts` and the Zod schemas of the shared packages. Do not edit it. The server registers its routes from the same catalog, and tests compare the routes and the document in both directions. `oas-3.1-schema-2022-10-07.json` is the official OpenAPI 3.1 schema for a check without network.

```bash
pnpm --filter @openkit/nanocore run openapi:generate
pnpm --filter @openkit/nanocore run openapi:validate
pnpm --filter @openkit/nanocore run openapi:check
```

`openapi:check` generates and validates the document and fails when the committed file is different. Generate it again also after an upgrade of Zod, because the same schema can then give a different JSON Schema.
