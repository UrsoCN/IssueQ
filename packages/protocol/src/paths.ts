import { z } from "zod";

/** Canonical repository-relative POSIX path. A boundary of '.' covers the root. */
export function normalizeRepositoryPath(value: string): string {
  const path = value.replaceAll("\\", "/");
  if (!path || path.includes("\0") || path.startsWith("/") || /^[a-z]:/i.test(path)) {
    throw new Error("Expected a repository-relative path without NUL or drive prefix");
  }
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw new Error("Path escapes the repository");
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || ".";
}

export const RepositoryPathSchema = z.string().transform((value, ctx) => {
  try { return normalizeRepositoryPath(value); }
  catch (error) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: (error as Error).message }); return z.NEVER; }
});
export const RepositoryFileSchema = RepositoryPathSchema.refine(value => value !== ".", "Expected a file path, not the repository root");
export const RepositoryHashesSchema = z.record(z.string(), z.string()).transform((entries, ctx) => {
  const normalized: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, hash] of Object.entries(entries)) {
    const parsed = RepositoryFileSchema.safeParse(key);
    if (!parsed.success) { ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "Invalid repository file path" }); continue; }
    if (normalized[parsed.data] !== undefined && normalized[parsed.data] !== hash) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "Conflicting hashes for equivalent paths" });
    }
    normalized[parsed.data] = hash;
  }
  return normalized;
});
