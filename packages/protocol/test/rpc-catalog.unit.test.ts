import { describe, expect, it } from "vitest";
import * as protocol from "@issueq/protocol";

describe("RPC contract catalog", () => {
  it("owns schemas and read-only classification for the complete transport surface", () => {
    const catalog = protocol.RPC_METHODS;
    expect(catalog).toBeDefined();
    for (const method of Object.keys(catalog) as protocol.RpcMethod[]) {
      expect(catalog[method]).toMatchObject({ inputSchema: expect.any(Object), outputSchema: expect.any(Object), readonly: expect.any(Boolean) });
    }
    expect(catalog["run.spawn"]!.inputSchema.parse({ taskId: "T" })).toMatchObject({ role: "coding", createWorktree: true });
    expect(() => catalog["task.get"]!.inputSchema.parse({})).toThrow();
    expect(catalog["daemon.status"]!.outputSchema.safeParse({ running: true }).success).toBe(false);
    expect(catalog["event.read"]!.readonly).toBe(false); // Named cursor advancement is a mutation.
    for (const method of ["run.list", "task.preparation.get", "integration.prerequisites", "task.dep.check"] as const) expect(catalog[method].readonly).toBe(true);
  });
});
