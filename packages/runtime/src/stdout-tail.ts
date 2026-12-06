import type { StringDecoder } from "node:string_decoder";

/** Bounded byte window, aligned to complete decoded UTF-8 code points. */
export function createStdoutTail(decoder: StringDecoder, maxBytes = 256 * 1024) {
  let tail = Buffer.alloc(0);
  const retain = (decoded: string) => {
    if (!decoded) return;
    const bytes = Buffer.from(decoded, "utf8");
    tail = Buffer.from(bytes.length >= maxBytes ? bytes.subarray(-maxBytes) : Buffer.concat([tail, bytes]).subarray(-maxBytes));
    let start = 0;
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
    if (start) tail = tail.subarray(start);
  };
  return {
    append(chunk: Buffer) { retain(decoder.write(chunk)); },
    end() { retain(decoder.end()); },
    bytes() { return tail; },
    text() { return tail.toString("utf8"); },
  };
}
