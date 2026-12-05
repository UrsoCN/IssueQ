export const MAJOR_MINOR_TAG_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseReleaseArgs(args) {
  let dryRun = false;
  let prepareTag;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--dry-run" && !dryRun) dryRun = true;
    else if (arg === "--prepare" && prepareTag === undefined) {
      prepareTag = args[++index];
      if (!prepareTag || !MAJOR_MINOR_TAG_RE.test(prepareTag)) throw new Error("--prepare requires a MAJOR.MINOR tag (e.g. 0.4)");
    } else throw new Error(`Unknown or repeated release option: ${arg}`);
  }
  return { dryRun, prepareTag };
}

export function selectReleaseTag(latestTag, allTags, prepareTag) {
  if (!MAJOR_MINOR_TAG_RE.test(latestTag)) throw new Error("Expected a reachable MAJOR.MINOR tag");
  if (prepareTag === undefined) return latestTag;
  if (!MAJOR_MINOR_TAG_RE.test(prepareTag)) throw new Error("Expected a MAJOR.MINOR release target");
  if (allTags.includes(prepareTag)) throw new Error(`Tag ${prepareTag} already exists; normal release uses its reachable tag`);
  const [major, minor] = prepareTag.split(".").map(BigInt);
  const [previousMajor, previousMinor] = latestTag.split(".").map(BigInt);
  if (major < previousMajor || (major === previousMajor && minor <= previousMinor)) throw new Error(`Release target must be newer than ${latestTag}`);
  return prepareTag;
}
