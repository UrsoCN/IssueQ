import {
  errEnvelope,
  okEnvelope,
  toIssueQError,
} from "@issueq/protocol";

export interface OutputOptions {
  json?: boolean;
}

export function shouldOutputJson(opts: OutputOptions): boolean {
  if (opts.json === true) return true;
  if (process.env["ISSUEQ_OUTPUT"] === "json") return true;
  return !process.stdout.isTTY;
}

export function printSuccess<T>(
  data: T,
  opts: OutputOptions,
  humanFormatter?: (data: T) => string,
): void {
  if (shouldOutputJson(opts)) {
    process.stdout.write(JSON.stringify(okEnvelope(data)) + "\n");
    return;
  }
  if (humanFormatter) {
    process.stdout.write(humanFormatter(data) + "\n");
  } else {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
  }
}

export function printError(err: unknown, opts: OutputOptions): number {
  const normalized = toIssueQError(err);

  if (shouldOutputJson(opts)) {
    process.stdout.write(
      JSON.stringify(
        errEnvelope(normalized.code, normalized.message, normalized.details),
      ) + "\n",
    );
  } else {
    process.stderr.write(`Error [${normalized.code}]: ${normalized.message}\n`);
  }

  return normalized.exitCode;
}
