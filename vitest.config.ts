import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const sourceAliases = Object.fromEntries(
  ["protocol", "core", "git", "runtime", "cli", "mcp", "dsh-plugin"].map((name) => [
    `@issueq/${name}`,
    fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url)),
  ]),
);
const builtAliases = Object.fromEntries(
  Object.keys(sourceAliases).map((name) => [
    name,
    fileURLToPath(new URL(`./packages/${name.slice("@issueq/".length)}/dist/index.js`, import.meta.url)),
  ]),
);

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 15_000,
    projects: [
      {
        extends: true,
        resolve: { alias: sourceAliases },
        test: {
          name: "unit",
          include: ["packages/*/test/**/*.unit.test.ts", "scripts/test/**/*.unit.test.mjs"],
          testTimeout: 5_000,
        },
      },
      {
        extends: true,
        resolve: { alias: sourceAliases },
        test: {
          name: "integration",
          include: ["packages/*/test/**/*.integration.test.ts"],
        },
      },
      {
        extends: true,
        resolve: { alias: builtAliases },
        test: {
          name: "e2e",
          include: ["packages/*/test/**/*.e2e.test.ts"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      reporter: ["text", "html", "json-summary"],
      thresholds: {
        statements: 65,
        lines: 65,
        branches: 65,
        functions: 85,
        "packages/core/src/state-machine.ts": { statements: 100, lines: 100, branches: 80, functions: 100 },
        "packages/core/src/scoreboard.ts": { statements: 90, lines: 90, branches: 90, functions: 85 },
        "packages/core/src/validator.ts": { statements: 85, lines: 85, branches: 85, functions: 100 },
      },
    },
  },
});
