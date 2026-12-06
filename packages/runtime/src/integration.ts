import path from "node:path";
import type { IssueQService, ResourceScoreboard } from "@issueq/core";
import { WorktreeManager, anchorCommitRef, assertDeliveryWorkspace, captureGitFileHashes, composeDependencyCommit, deliverRefWithReceipt, getHeadCommit, resolveRef, runGit } from "@issueq/git";
import { IssueQError, toIssueQError, type IntegrationRecord, type QAReport } from "@issueq/protocol";
import { refreshWorktreeAccounting } from "./maintenance.js";

interface IntegrationHooks {
  launchCi(record: IntegrationRecord): Promise<void>;
  cleanupWorktree(worktreePath: string): Promise<void>;
  exclusive<T>(operation: () => Promise<T>): Promise<T>;
  stopping(): boolean;
  suspended(): boolean;
}

/** Independent, persisted queue. Requests are explicit; task scheduler enablement is unrelated. */
export class IntegrationCoordinator {
  private current: Promise<void> | null = null;
  private building: Promise<void> | null = null;
  private notified = false;
  constructor(private readonly service: IssueQService, private readonly scoreboard: ResourceScoreboard, private readonly hooks: IntegrationHooks) {}

  drain(): Promise<void> {
    if (this.hooks.stopping() || this.hooks.suspended()) return Promise.resolve();
    if (this.current) { this.notified = true; return this.current; }
    this.current = Promise.resolve().then(async () => {
      do {
        this.notified = false;
        for (const record of this.service.integrations.pending()) {
          if (this.hooks.stopping() || this.hooks.suspended()) break;
          if (record.status === "QUEUED") {
            this.building = this.build(record);
            try { await this.building; } finally { this.building = null; }
          }
          else if (record.status === "APPROVED" || record.status === "DELIVERING") {
            try { await this.hooks.exclusive(() => this.deliver(record.id)); }
            catch (error) {
              this.service.recordDiagnostic({ stage: "integration_delivery", taskId: record.taskId }, error);
              // An applied Git side effect must remain replayable even if SQLite projection fails.
              const current = this.service.integrations.get(record.id);
              const receipt = current.delivery ? await resolveRef(this.service.paths.repoRoot, current.delivery.receiptRef) : null;
              if (!receipt) {
                const failure = toIssueQError(error);
                this.service.integrations.fail(record.id, "delivery_rejected", { message: failure.message, code: failure.code }, true);
              }
            }
          }
        }
      } while (this.notified && !this.hooks.stopping() && !this.hooks.suspended());
    }).catch(error => { this.service.recordDiagnostic({ stage: "integration_queue" }, error); }).finally(() => { this.current = null; });
    return this.current;
  }

  wait(): Promise<void> { return this.current ?? Promise.resolve(); }

  /** Delivery invokes the mutation barrier from inside drain(), so never wait for that drain itself. */
  waitForBuild(): Promise<void> { return this.building ?? Promise.resolve(); }

  async assertTarget(record: IntegrationRecord): Promise<void> {
    if (!record.build || await resolveRef(this.service.paths.repoRoot, record.targetRef) !== record.build.targetCommit) {
      throw new IssueQError("DEPENDENCY_UNSATISFIED", "Integration target baseline changed; request a new candidate", { integrationId: record.id });
    }
    this.service.integrations.assertCurrent(record);
  }

  private async assertDeliveredInputs(record: IntegrationRecord, targetCommit: string): Promise<void> {
    const prerequisites = this.service.integrations.getPrerequisites(record.id);
    if (prerequisites.blockers.length) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Integration dependencies are not delivered", { blockers: prerequisites.blockers });
    for (const upstream of prerequisites.versions) {
      try { await runGit(this.service.paths.repoRoot, ["merge-base", "--is-ancestor", upstream.deliveredCommit, targetCommit]); }
      catch { throw new IssueQError("DEPENDENCY_UNSATISFIED", "Integration target no longer contains the approved upstream delivery", { upstream }); }
    }
  }

  private async build(record: IntegrationRecord): Promise<void> {
    let runId: string | undefined; let workspace: string | undefined;
    const token = `integration:${record.id}`;
    try {
      this.service.integrations.assertCurrent(record);
      if (this.service.integrations.getPrerequisites(record.id).blockers.length) return;
      refreshWorktreeAccounting(this.service, this.scoreboard);
      const config = this.service.loadConfig();
      this.scoreboard.updateLimits({ concurrency: config.concurrency, maxWorktrees: config.maxWorktrees, speculativeBudget: config.scheduler.speculativeBudget });
      if (!this.scoreboard.acquire(token, "integrator", true, { enforceLimits: true })) return;
      const repo = this.service.paths.repoRoot;
      await assertDeliveryWorkspace(repo, record.targetRef);
      const targetCommit = await resolveRef(repo, record.targetRef);
      const baseCommit = targetCommit ?? record.rootCommit;
      if (await resolveRef(repo, `${baseCommit}^{commit}`) !== baseCommit || await resolveRef(repo, `${record.sourceCommit}^{commit}`) !== record.sourceCommit) throw new IssueQError("GIT_ERROR", "Integration input commits are missing");
      await this.assertDeliveredInputs(record, baseCommit);
      if (this.hooks.stopping()) return;
      const manager = new WorktreeManager(repo, this.service.paths.worktreesDir);
      workspace = manager.pathFor(record.id);
      record = this.service.integrations.claimBuild(record.id, { targetCommit, baseCommit, worktreePath: workspace, logPath: path.join(this.service.paths.logsDir, `${record.id}.ci.log`) });
      runId = record.build!.runId;
      this.scoreboard.rekey(token, runId, true);
      const candidateCommit = await composeDependencyCommit(repo, baseCommit, [record.sourceCommit]);
      await this.assertTarget(record);
      const candidateRef = `refs/issueq/integrations/${record.id}`;
      await anchorCommitRef(repo, candidateRef, candidateCommit);
      const files = await captureGitFileHashes(repo, candidateCommit);
      await manager.create({ name: record.id, baseRef: candidateCommit });
      if (this.hooks.stopping()) throw new IssueQError("INVALID_STATE_TRANSITION", "Supervisor stopped during integration startup");
      record = this.service.integrations.publishCandidate(record.id, { commit: candidateCommit, ref: candidateRef, files });
      await this.hooks.launchCi(record);
    } catch (error) {
      const failure = toIssueQError(error);
      if (runId) this.service.finishInterruptedRun(runId, "FAILED", failure.message, "candidate_build_failed");
      this.service.integrations.fail(record.id, "candidate_build_failed", { message: failure.message, code: failure.code, ...failure.details });
      this.service.recordDiagnostic({ stage: "integration_build", taskId: record.taskId, runId }, error);
      if (workspace) await this.hooks.cleanupWorktree(workspace);
    } finally {
      this.scoreboard.release(token);
      if (runId && ["FAILED", "CANCELLED", "TIMEOUT"].includes(this.service.getRun(runId).status)) this.scoreboard.release(runId);
      refreshWorktreeAccounting(this.service, this.scoreboard);
    }
  }

  async validateResult(record: IntegrationRecord, exitCode: number, timedOut: boolean, summary: string): Promise<QAReport> {
    let verdict: QAReport["verdict"] = timedOut ? "INCONCLUSIVE" : exitCode === 0 ? "PASSED" : "FAILED";
    let validationError: string | undefined;
    if (verdict === "PASSED") {
      try {
        if (!record.candidate || !record.build || await getHeadCommit(record.build.worktreePath) !== record.candidate.commit ||
          (await runGit(record.build.worktreePath, ["diff", "HEAD", "--name-only", "--"])).stdout) {
          throw new IssueQError("INVALID_INPUT", "CI changed the candidate commit or tracked files");
        }
      } catch (error) { verdict = "INCONCLUSIVE"; validationError = toIssueQError(error).message; }
    }
    return { verdict, summary: validationError ?? summary, details: { exitCode, timedOut, ciCommand: record.ciCommand, candidateCommit: record.candidate?.commit, ...(validationError ? { validationError } : {}) } };
  }

  private async deliver(integrationId: string): Promise<void> {
    const record = this.service.integrations.get(integrationId);
    if (record.delivery?.appliedAt) return;
    const repo = this.service.paths.repoRoot;
    const receipt = record.delivery ? await resolveRef(repo, record.delivery.receiptRef) : null;
    if (receipt) {
      if (receipt !== record.delivery!.candidateCommit) throw new IssueQError("GIT_ERROR", "Delivery receipt does not match the persisted intent");
    } else {
      await this.assertTarget(record);
      await assertDeliveryWorkspace(repo, record.targetRef);
      await this.assertDeliveredInputs(record, record.build!.baseCommit);
      // No await between the final source gate and durable intent; DB mutation barrier spans Git and projection.
      this.service.integrations.assertCurrent(record);
      const intent = this.service.integrations.stageDelivery(record.id, { checkoutPaths: [] });
      await deliverRefWithReceipt(repo, intent);
    }
    const candidateCommit = record.delivery?.candidateCommit ?? record.candidate!.commit;
    this.service.integrations.applyDelivery(record.id, { files: await captureGitFileHashes(repo, candidateCommit) });
    this.notified = true; // Revisit downstream requests that appeared before this upstream in the queue.
  }
}
