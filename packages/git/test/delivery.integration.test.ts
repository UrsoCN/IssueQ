import { describe, expect, it } from "vitest";
import { deliverRefWithReceipt, getHeadCommit, resolveRef, runGit } from "@issueq/git";
import { createTestGitRepo, createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("atomic receipt-backed Git delivery", () => {
  it("updates target and receipt together and rejects a moved target without creating a receipt", async () => {
    const repo = await createTestGitRepo(scope, "issueq-delivery-");
    const root = (await getHeadCommit(repo))!;
    const targetRef = "refs/heads/integration"; const receiptRef = "refs/issueq/deliveries/test";
    await deliverRefWithReceipt(repo, { targetRef, receiptRef, expectedTargetCommit: null, candidateCommit: root });
    expect(await resolveRef(repo, targetRef)).toBe(root); expect(await resolveRef(repo, receiptRef)).toBe(root);
    await deliverRefWithReceipt(repo, { targetRef, receiptRef, expectedTargetCommit: null, candidateCommit: root });
    await expect(deliverRefWithReceipt(repo, { targetRef, receiptRef: `${receiptRef}-other`, expectedTargetCommit: null, candidateCommit: root })).rejects.toThrow();
    expect(await resolveRef(repo, `${receiptRef}-other`)).toBeNull();
    await runGit(repo, ["symbolic-ref", "refs/heads/alias", targetRef]);
    await expect(deliverRefWithReceipt(repo, { targetRef: "refs/heads/alias", receiptRef: `${receiptRef}-alias`, expectedTargetCommit: root, candidateCommit: root })).rejects.toThrow("symbolic");
  });
});
