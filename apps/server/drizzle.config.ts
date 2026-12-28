import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './drizzle',
  // better-sqlite3 prepares one statement at a time, so every migration needs breakpoints.
  breakpoints: true,
});
