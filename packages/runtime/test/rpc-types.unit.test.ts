import { describe, expect, expectTypeOf, it } from "vitest";
import { DaemonClient } from "@issueq/runtime";
import type { AgentRunRecord, DaemonStatusOutput, RpcOutput } from "@issueq/protocol";

// Compiled by typecheck:test, never invoked: these assertions must not open sockets.
function assertRpcTypes(client: DaemonClient) {
  expectTypeOf(client.call("daemon.status")).toEqualTypeOf<Promise<DaemonStatusOutput>>();
  expectTypeOf(client.call("run.list", { role: "coding" })).toEqualTypeOf<Promise<AgentRunRecord[]>>();
  expectTypeOf(client.call("task.preparation.get", { taskId: "T" })).toEqualTypeOf<Promise<RpcOutput<"task.preparation.get">>>();
  expectTypeOf(client.callRaw("experimental.method")).toEqualTypeOf<Promise<unknown>>();
  expectTypeOf(client.call("event.wait", { types: ["QA_FAILED"], timeoutMs: 100 })).toEqualTypeOf<Promise<RpcOutput<"event.wait">>>();
  // @ts-expect-error Unknown methods require explicit raw transport.
  client.call("unknown.method");
  // @ts-expect-error Required method input cannot be omitted.
  client.call("task.get");
  // @ts-expect-error Wrong input fields cannot infer a broader method.
  client.call("task.get", { runId: "R" });
  // @ts-expect-error No-argument methods reject extra fields at compile time too.
  client.call("daemon.status", { unexpected: true });
  // @ts-expect-error Domain enum values are not arbitrary strings.
  client.call("run.list", { role: "unknown" });
  // @ts-expect-error Waiting is always read-only and cannot advance a cursor.
  client.call("event.wait", { advanceCursor: true });
  // @ts-expect-error Callers cannot declare an arbitrary result type.
  client.call<{ unchecked: true }>("daemon.status");
}

describe("typed RPC client", () => {
  it("keeps compile-time contract assertions in the test typecheck", () => {
    expect(assertRpcTypes).toBeTypeOf("function");
  });
});
