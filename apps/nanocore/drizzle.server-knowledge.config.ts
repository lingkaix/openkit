import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './drizzle/kit-schema.ts',
  out: './drizzle/services/server-knowledge',
  dialect: 'sqlite',
});
