import crypto from "node:crypto";
import net from "node:net";
import { resolveActiveSocketPath } from "@issueq/core";
import {
  IssueQError,
  JsonRpcResponseSchema,
  parseRpcInput,
  parseRpcOutput,
  type RpcMethod,
  type RpcOutput,
  type RpcCallArgs,
  type JsonRpcRequest,
} from "@issueq/protocol";

export class DaemonClient {
  constructor(private readonly socketPath: string) {}

  static forRepo(repoRoot: string): DaemonClient {
    return new DaemonClient(resolveActiveSocketPath(repoRoot));
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  async call<M extends RpcMethod>(method: M, ...args: RpcCallArgs<NoInfer<M>>): Promise<RpcOutput<M>> {
    const input = parseRpcInput(method, args[0]);
    const timeoutMs = args[1] ?? (method === "event.wait" ? (input as { timeoutMs: number }).timeoutMs + 1500 : undefined);
    return parseRpcOutput(method, await this.callRaw(method, input, timeoutMs));
  }

  /** Explicit untyped transport for experimental peers and wire-level diagnostics. */
  async callRaw(
    method: string,
    params?: unknown,
    timeoutMs = 10_000,
  ): Promise<unknown> {
    const id = crypto.randomBytes(6).toString("hex");
    const request: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<unknown>((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      socket.setEncoding("utf8");
      let buffer = "";
      let finished = false;

      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        socket.destroy();
        reject(
          new IssueQError(
            "DAEMON_UNAVAILABLE",
            `Timed out waiting for daemon response on ${this.socketPath}`,
          ),
        );
      }, timeoutMs);

      const finish = (err: Error | null, value?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(value);
      };

      socket.on("connect", () => {
        socket.write(JSON.stringify(request) + "\n");
      });

      socket.on("data", (chunk) => {
        if (finished) return;
        buffer += chunk;
        const idx = buffer.indexOf("\n");
        if (idx === -1) return;
        const line = buffer.slice(0, idx).trim();
        try {
          const parsed = JsonRpcResponseSchema.parse(JSON.parse(line));
          if (parsed.id !== id) throw new Error("Response ID does not match request");
          if (parsed.error) {
            const code = parsed.error.data?.code ?? "INTERNAL_ERROR";
            finish(
              new IssueQError(code, parsed.error.message, parsed.error.data?.details),
            );
          } else {
            finish(null, parsed.result);
          }
        } catch (err) {
          finish(
            new IssueQError(
              "INTERNAL_ERROR",
              `Malformed daemon response: ${(err as Error).message}`,
            ),
          );
        }
      });

      socket.on("error", (err) => {
        finish(
          new IssueQError(
            "DAEMON_UNAVAILABLE",
            `Cannot connect to IssueQ daemon at ${this.socketPath}: ${err.message}`,
          ),
        );
      });
      const disconnected = () => finish(new IssueQError("DAEMON_UNAVAILABLE", `Daemon disconnected before responding on ${this.socketPath}`));
      socket.on("end", disconnected);
      socket.on("close", disconnected);
    });
  }

  async isReachable(): Promise<boolean> {
    try {
      await this.call("daemon.status", undefined, 1500);
      return true;
    } catch {
      return false;
    }
  }
}
