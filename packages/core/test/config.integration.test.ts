import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("Validated configuration", () => {
  it.each([
    ['{"concurrency":{"coding":-1}}', 'concurrency.coding'],
    ['{"concurrency":{"qa":1.5}}', 'concurrency.qa'],
    ['{"concurrency":{"unknown":2}}', 'concurrency'],
    ['{"leaseMs":500,"heartbeatIntervalMs":1000}', 'heartbeatIntervalMs'],
    ['{"defaultAdapter":"missing"}', 'defaultAdapter'],
    ['{"cliAdapters":[{"name":"x"}]}', 'cliAdapters.0.command'],
    ['{invalid json', 'config.json'],
  ])("rejects %s with a field error", (json, field) => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-config-"));
    fs.writeFileSync(service.paths.configPath, json);
    expect(() => service.loadConfig()).toThrow(field);
  });
  it("fills omitted defaults without replacing explicitly configured values", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-config-defaults-"));
    fs.writeFileSync(service.paths.configPath, JSON.stringify({ concurrency: { coding: 0 }, maxWorktrees: 2 }));
    expect(service.loadConfig()).toMatchObject({ concurrency: { coding: 0, qa: 3 }, maxWorktrees: 2 });
  });
});
