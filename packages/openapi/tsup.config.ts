import { defineConfig } from 'tsup';

/**
 * Dependencies stay external: installing this package installs them, and the core
 * library is not bundled into the CLI. Two entries so importing the converter does
 * not load the MCP SDK; `serve` and the bin do.
 */
const shared = {
  format: ['esm'],
  target: 'es2022',
  splitting: false,
  sourcemap: true,
  // The dev tsconfig maps the core package onto its source. Building with that
  // map inlines the library. This config leaves the import as a package name.
  tsconfig: 'tsconfig.build.json',
  skipNodeModulesBundle: true,
  // String entries, not regexes: tsup forwards these to esbuild as package names,
  // which also covers subpath imports. The core package is a workspace symlink
  // whose real path sits outside node_modules, so skipNodeModulesBundle does not
  // see it and would otherwise inline the library.
  external: ['@axium-lab/http-tools', '@apidevtools/swagger-parser', '@modelcontextprotocol/sdk', 'zod'],
} as const;

export default defineConfig([
  {
    ...shared,
    entry: ['src/index.ts', 'src/serve.ts'],
    dts: true,
    clean: true,
  },
  {
    ...shared,
    entry: { cli: 'src/cli.ts' },
    dts: false,
    clean: false,
    banner: { js: '#!/usr/bin/env node' },
  },
]);
