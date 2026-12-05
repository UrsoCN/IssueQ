import { describe, expect, it } from "vitest";
import { computeDownstreamFanout, wouldCreateCycle } from "@issueq/core";

describe("@issueq/core Task DAG & DependencyChecker", () => {
  it("counts a deep chain without recursion or double counting", () => {
    const edges = Array.from({ length: 9999 }, (_, i) => ({ taskId: String(i + 1), dependsOnTaskId: String(i), depStage: "action" as const }));
    const counts = computeDownstreamFanout(edges);
    expect(counts.get("0")).toBe(9999);
    expect(counts.get("5000")).toBe(4999);
    expect(counts.get("9999")).toBe(0);
  });
  it("detects direct, self, and multi-hop cycles while allowing diamond DAGs", () => {
    const edges = [
      { taskId: "C", dependsOnTaskId: "A", depStage: "action" as const },
      { taskId: "E", dependsOnTaskId: "B", depStage: "action" as const },
      { taskId: "E", dependsOnTaskId: "C", depStage: "action" as const },
    ];

    // Self-loop
    expect(wouldCreateCycle(edges, "A", "A")).toBe(true);
    // Direct cycle (A depends on C while C depends on A)
    expect(wouldCreateCycle(edges, "A", "C")).toBe(true);
    // Multi-hop cycle (A -> E -> C -> A)
    expect(wouldCreateCycle(edges, "A", "E")).toBe(true);
    // Valid additional edge in diamond (B -> A creates A <- B, A <- C, B <- E, C <- E)
    expect(wouldCreateCycle(edges, "B", "A")).toBe(false);

    // Transitive downstream fanout counts
    const fanout = computeDownstreamFanout([
      ...edges,
      { taskId: "B", dependsOnTaskId: "A", depStage: "action" as const },
    ]);
    expect(fanout.get("A")).toBe(3); // B, C, E
    expect(fanout.get("B")).toBe(1); // E
    expect(fanout.get("C")).toBe(1); // E
    expect(fanout.get("E")).toBe(0);
  });
});
