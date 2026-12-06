import { StringDecoder } from "node:string_decoder";
import { describe, expect, it } from "vitest";
import { createStdoutTail } from "../src/stdout-tail.js";

describe("UTF-8 stdout tail", () => {
  it("decodes fragmented UTF-8 without corrupting the final JSON", () => {
    const tail = createStdoutTail(new StringDecoder("utf8"));
    const bytes = Buffer.from('prefix\n{"summary":"尾部🙂"}\n');
    for (const byte of bytes) tail.append(Buffer.from([byte]));
    tail.end();
    expect(tail.text()).toBe(bytes.toString());
  });

  it("bounds bytes, not UTF-16 length, and does not split the first retained code point", () => {
    const tail = createStdoutTail(new StringDecoder("utf8"), 8);
    tail.append(Buffer.from("abcdef🙂尾部"));
    tail.end();
    expect(tail.text()).toBe("尾部");
    expect(tail.bytes().length).toBeLessThanOrEqual(8);
    tail.append(Buffer.from("!"));
    expect(tail.text()).toBe("尾部!");
  });

  it("keeps moving after an exact 256 KiB capture and retains bounded final bytes", () => {
    const tail = createStdoutTail(new StringDecoder("utf8"));
    tail.append(Buffer.alloc(256 * 1024, 120));
    tail.append(Buffer.from('\n{"verdict":"PASSED"}\n'));
    tail.end();
    expect(tail.text().endsWith('\n{"verdict":"PASSED"}\n')).toBe(true);
    expect(tail.bytes().length).toBe(256 * 1024);
  });
});
