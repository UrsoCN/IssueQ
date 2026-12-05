import { describe, expect, it } from "vitest";
import { parseReleaseArgs, selectReleaseTag } from "../release-support.mjs";

describe("release preparation", () => {
  it("preserves normal and dry-run release behavior", () => {
    expect(parseReleaseArgs([])).toEqual({ dryRun: false, prepareTag: undefined });
    expect(parseReleaseArgs(["--dry-run"])).toMatchObject({ dryRun: true });
    expect(selectReleaseTag("0.3", ["0.1", "0.2", "0.3"])).toBe("0.3");
  });
  it("prepares a future tag without requiring a tag on the previous commit", () => {
    const options = parseReleaseArgs(["--prepare", "0.4", "--dry-run"]);
    expect(options).toEqual({ dryRun: true, prepareTag: "0.4" });
    expect(selectReleaseTag("0.3", ["0.1", "0.3"], options.prepareTag)).toBe("0.4");
  });
  it.each(["v0.4", "0.4.1", "00.4", "0.03", "next"])("rejects malformed target %s", target => {
    expect(() => parseReleaseArgs(["--prepare", target])).toThrow("MAJOR.MINOR");
  });
  it("rejects a reused tag, downgrade and unknown or incomplete options", () => {
    expect(() => selectReleaseTag("0.3", ["0.3", "0.4"], "0.4")).toThrow("already exists");
    expect(() => selectReleaseTag("1.0", ["1.0"], "0.9")).toThrow("newer");
    expect(() => parseReleaseArgs(["--prepare"])).toThrow();
    expect(() => parseReleaseArgs(["--prepare", "0.4", "--prepare", "0.5"])).toThrow();
    expect(() => parseReleaseArgs(["--skip-checks"])).toThrow();
  });
});
