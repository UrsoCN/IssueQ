import fs from "node:fs";
import path from "node:path";
import { PreparedManifestSchema, type AgentRole, type PreparedManifestInput } from "@issueq/protocol";
import type { AgentAdapter, AgentRequest, AgentRunHandle, AgentRunResult } from "@issueq/runtime";

interface PendingRun {
  request: AgentRequest;
  finish: (result: AgentRunResult) => void;
  completing: boolean;
}

/** Workers finish only when the test releases them, independently of machine speed. */
export class ControlledAdapter implements AgentAdapter {
  readonly name = "mock";
  readonly capabilities: readonly AgentRole[] = ["coding", "prep", "qa", "repair", "planner", "integrator"];
  private readonly pending = new Map<string, PendingRun>();

  constructor(private readonly options: {
    onStart?: (request: AgentRequest) => void;
    onComplete?: (request: AgentRequest) => void | Promise<void>;
    prepManifestForTask?: (request: AgentRequest) => PreparedManifestInput | Promise<PreparedManifestInput>;
    writePrepManifest?: boolean;
  } = {}) {}

  get requests(): AgentRequest[] {
    return [...this.pending.values()].map((entry) => entry.request);
  }

  async start(request: AgentRequest): Promise<AgentRunHandle> {
    fs.mkdirSync(path.dirname(request.logPath), { recursive: true });
    fs.writeFileSync(request.logPath, `[controlled] starting ${request.runId}\n`);
    let finish!: PendingRun["finish"];
    const done = new Promise<AgentRunResult>((resolve) => { finish = resolve; });
    this.pending.set(request.runId, { request, finish, completing: false });
    this.options.onStart?.(request);
    return {
      done,
      cancel: async () => {
        if (this.pending.delete(request.runId)) {
          finish({ exitCode: 1, summary: "Controlled worker cancelled", rawLogPath: request.logPath });
        }
      },
    };
  }

  async complete(taskId: string, role: AgentRole = "coding"): Promise<void> {
    const entry = [...this.pending.values()].find((candidate) =>
      candidate.request.taskId === taskId && candidate.request.role === role,
    );
    if (!entry || entry.completing) throw new Error(`No pending ${role} worker for ${taskId}`);
    entry.completing = true;
    const request = entry.request;
    try {
      await this.options.onComplete?.(request);
      const manifestPath = request.env?.["ISSUEQ_PREP_MANIFEST_PATH"];
      if (role === "prep" && manifestPath && this.options.writePrepManifest !== false) {
        const manifest = PreparedManifestSchema.parse({ snapshotId: request.snapshotId, ...await this.options.prepManifestForTask?.(request) });
        fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
        fs.writeFileSync(manifestPath, JSON.stringify(manifest) + "\n");
      }
      entry.finish({ exitCode: 0, summary: `Completed ${taskId} ${role}`, rawLogPath: request.logPath });
    } catch (error) {
      entry.finish({ exitCode: 1, summary: String(error), rawLogPath: request.logPath });
      throw error;
    } finally {
      this.pending.delete(request.runId);
    }
  }
}
