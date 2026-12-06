#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const packagesDir = path.join(repoRoot, "packages");

const errors = [];

function walkTsFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g;

const LAYER_FORBIDDEN = {
  protocol: [
    /^node:/,
    /^@issueq\//,
    /^better-sqlite3$/,
    /^commander$/,
  ],
  core: [
    /^@issueq\/runtime$/,
    /^@issueq\/cli$/,
    /^@issueq\/git$/,
    /^node:child_process$/,
    /^node:net$/,
    /^commander$/,
  ],
  git: [
    /^@issueq\/core$/,
    /^@issueq\/runtime$/,
    /^@issueq\/cli$/,
    /^better-sqlite3$/,
    /^commander$/,
  ],
  runtime: [
    /^@issueq\/cli$/,
    /^commander$/,
  ],
  cli: [
    /^better-sqlite3$/,
    /^node:net$/,
  ],
  mcp: [/^@issueq\/(core|git|cli|dsh-plugin)$/, /^better-sqlite3$/, /^node:net$/],
  "dsh-plugin": [/^@issueq\/(core|git|cli|mcp)$/, /^better-sqlite3$/, /^node:net$/],
};

// Frontends never become dependencies of the foundation.
for (const layer of ["protocol", "core", "git", "runtime", "cli"]) {
  LAYER_FORBIDDEN[layer].push(/^@issueq\/(mcp|dsh-plugin)$/);
}

for (const pkgName of fs.readdirSync(packagesDir)) {
  const pkgRoot = path.join(packagesDir, pkgName);
  if (!fs.statSync(pkgRoot).isDirectory()) continue;

  const srcDir = path.join(pkgRoot, "src");
  const testDir = path.join(pkgRoot, "test");

  for (const filePath of [...walkTsFiles(srcDir), ...walkTsFiles(testDir)]) {
    const rel = path.relative(repoRoot, filePath);
    const isSrc = filePath.startsWith(srcDir + path.sep);
    const content = fs.readFileSync(filePath, "utf8");

    if (content.includes("\r\n")) {
      errors.push(`${rel}: contains CRLF line endings; expected LF`);
    }

    // Check imports
    IMPORT_RE.lastIndex = 0;
    let match;
    while ((match = IMPORT_RE.exec(content)) !== null) {
      const specifier = match[1];
      if (!specifier) continue;

      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !specifier.endsWith(".js") &&
        !specifier.endsWith(".json")
      ) {
        errors.push(
          `${rel}: relative ESM import "${specifier}" must include .js extension`,
        );
      }

      if (isSrc && LAYER_FORBIDDEN[pkgName]) {
        for (const forbidden of LAYER_FORBIDDEN[pkgName]) {
          if (forbidden.test(specifier)) {
            errors.push(
              `${rel}: layer boundary violation — @issueq/${pkgName} must not import "${specifier}"`,
            );
          }
        }
      }
    }

    if (isSrc) {
      if (/\bconsole\.(log|error|warn)\s*\(/.test(content)) {
        errors.push(
          `${rel}: avoid console.log/warn/error in src/; use structured output or log streams`,
        );
      }

      if (pkgName === "git") {
        if (/\b(exec|execSync)\s*\(/.test(content) && !/\bexecFile/.test(content)) {
          errors.push(
            `${rel}: @issueq/git must use execFile("git", args), never shell-interpolated exec()`,
          );
        }
      }
    }
  }
}

if (errors.length > 0) {
  process.stderr.write(`Lint failed with ${errors.length} issue(s):\n`);
  for (const err of errors) {
    process.stderr.write(`  - ${err}\n`);
  }
  process.exit(1);
}

process.stdout.write("Lint passed.\n");
