export const modes = ["baseline", "eager", "selective", "deferred"];
export const scenarios = ["chain", "fanout", "mixed"];
export const keys = ["left", "right", "hint"];
export function workload(scenario) {
  if (!scenarios.includes(scenario)) throw new Error(`Unknown scenario: ${scenario}`);
  const dependencies = scenario === "chain" ? { A: [], B: ["A"], C: ["B"], D: ["C"] }
    : scenario === "fanout" ? { A: [], B: ["A"], C: ["A"], D: ["A"] }
    : { A: [], B: ["A"], C: ["A"], D: ["B", "C"] };
  const changes = Object.fromEntries(Object.keys(dependencies).map(id => [id, {}]));
  for (const [child, parents] of Object.entries(dependencies)) for (const parent of parents) {
    const changedKeys = scenario === "chain" ? ["left"] : scenario === "fanout" ? ["hint"]
      : child !== "D" ? ["left", "hint"] : parent === "B" ? ["left"] : ["hint"];
    for (const key of changedKeys) changes[parent][`data/${child}/${key}.txt`] = `${key}:from:${parent}`;
  }
  const initial = Object.fromEntries(Object.keys(dependencies).flatMap(id => keys.map(key => [`data/${id}/${key}.txt`, `${key}:${id}:initial`])));
  const final = { ...initial, ...Object.assign({}, ...Object.values(changes)) };
  return { dependencies, changes, initial, expected: Object.fromEntries(Object.keys(dependencies).map(id => [id,
    { taskId: id, values: Object.fromEntries(keys.map(key => [key, final[`data/${id}/${key}.txt`]])), dependencies: dependencies[id] }])) };
}
