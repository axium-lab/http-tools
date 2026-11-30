import { defineConfig } from 'vitest/config';

const root = new URL('.', import.meta.url).pathname;

export default defineConfig({
  root,
  resolve: {
    alias: {
      // Exercise the working tree. The published package resolves to dist/.
      '@axium-lab/http-tools': new URL('../../src/index.ts', import.meta.url).pathname,
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
