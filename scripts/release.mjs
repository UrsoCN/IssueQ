#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runReleaseAgentSmoke } from "./agent-smoke-support.mjs";
import { MAJOR_MINOR_TAG_RE, parseReleaseArgs, selectReleaseTag } from "./release-support.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
let dryRun = false;
let prepareTag;

const YYMMDD_RE = /^\d{6}$/;

function fail(message) {
  process.stderr.write(`[release] ERROR: ${message}\n`);
  process.exit(1);
}

function log(message) {
  process.stdout.write(`[release] ${message}\n`);
}

function runGit(args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err && err.stderr
        ? String(err.stderr).trim()
        : String(err);
    fail(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

function runPnpmStep(scriptName) {
  log(`Running: pnpm ${scriptName}`);
  try {
    execFileSync("pnpm", [scriptName], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  } catch {
    fail(`Pre-release check failed at "pnpm ${scriptName}".`);
  }
}

function resolveReleaseVersion() {
  const mergedTagsRaw = runGit(["tag", "--merged", "HEAD", "--sort=-v:refname"]);
  const mergedTags = mergedTagsRaw
    ? mergedTagsRaw
        .split(/\r?\n/)
        .map((t) => t.trim())
        .filter(Boolean)
    : [];

  const latestTag = mergedTags.find((tag) => MAJOR_MINOR_TAG_RE.test(tag));
  if (!latestTag) {
    const foundHint =
      mergedTags.length > 0
        ? ` Found reachable tags: ${mergedTags.join(", ")}.`
        : " No reachable git tags found on HEAD.";
    fail(
      `Expected a reachable git tag in MAJOR.MINOR format (e.g. "0.1").${foundHint} Create one with: git tag -a 0.1 -m "Release 0.1"`,
    );
  }

  const commitMeta = runGit([
    "log",
    "-1",
    "--format=%h|%cd|%ci",
    "--date=format:%y%m%d",
  ]);
  const [shortHash, commitDate, commitIso] = commitMeta.split("|");
  if (!commitDate || !YYMMDD_RE.test(commitDate)) {
    fail(`Unexpected commit date format from git log: "${commitMeta}"`);
  }

  const targetTag = selectReleaseTag(latestTag, runGit(["tag", "--list"]).split(/\r?\n/), prepareTag);
  return {
    latestTag,
    targetTag,
    shortHash,
    commitDate,
    commitIso,
    version: `${targetTag}.${commitDate}`,
  };
}

function collectPackageJsonPaths() {
  const paths = [path.join(repoRoot, "package.json")];
  const packagesDir = path.join(repoRoot, "packages");
  if (fs.existsSync(packagesDir)) {
    const entries = fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    for (const dirName of entries) {
      const pkgPath = path.join(packagesDir, dirName, "package.json");
      if (fs.existsSync(pkgPath)) {
        paths.push(pkgPath);
      }
    }
  }
  return paths;
}

function syncPackageVersions(targetVersion) {
  const pkgPaths = collectPackageJsonPaths();
  const changes = [];

  for (const pkgPath of pkgPaths) {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(raw);
    const rel = path.relative(repoRoot, pkgPath);
    const prevVersion = pkg.version;

    if (prevVersion === targetVersion) {
      changes.push({ rel, name: pkg.name, prevVersion, changed: false });
      continue;
    }

    pkg.version = targetVersion;
    if (!dryRun) {
      fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    }
    changes.push({ rel, name: pkg.name, prevVersion, changed: true });
  }

  return changes;
}

function main() {
  ({ dryRun, prepareTag } = parseReleaseArgs(process.argv.slice(2)));
  const info = resolveReleaseVersion();
  log(
    `Resolved version ${info.version} (target=${info.targetTag}, reachable=${info.latestTag}, commit=${info.shortHash}, date=${info.commitDate} / ${info.commitIso})`,
  );
  if (dryRun) {
    log("Dry-run mode enabled: package.json files will not be modified.");
  }

  // 1. Pre-release quality gates
  for (const step of ["build", "typecheck", "lint", "test"]) {
    runPnpmStep(step);
  }

  // 2. Opt-in live Agent gate, including --dry-run. Fail before changing versions.
  try {
    runReleaseAgentSmoke(repoRoot, { log });
  } catch (error) {
    fail(error.message);
  }

  // 3. Sync all workspace package.json versions
  log(`Synchronizing package.json versions to ${info.version}...`);
  const changes = syncPackageVersions(info.version);
  let updatedCount = 0;

  for (const item of changes) {
    if (item.changed) {
      updatedCount += 1;
      const verb = dryRun ? "would update" : "updated";
      log(`  - ${item.rel} (${item.name}): ${item.prevVersion} -> ${info.version} [${verb}]`);
    } else {
      log(`  - ${item.rel} (${item.name}): ${info.version} [unchanged]`);
    }
  }

  log(
    `Release checks passed. ${updatedCount}/${changes.length} package.json file(s) ${dryRun ? "would be " : ""}synced to ${info.version}.`,
  );
  if (prepareTag) log(`Prepared ${prepareTag}. Commit the verified release changes, then create the ${prepareTag} tag on that commit; no tag was created or moved.`);
}

try { main(); } catch (error) { fail(error.message); }
