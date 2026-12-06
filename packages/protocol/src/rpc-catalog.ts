import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import * as schemas from "./schemas.js";
import { DependencyStageSchema } from "./enums.js";
import { IssueQError, toIssueQError } from "./envelope.js";

const emptyInput = z.object({}).strict().default({});
function contract<I extends z.ZodTypeAny, O extends z.ZodTypeAny, R extends boolean>(inputSchema: I, outputSchema: O, readonly: R) {
  return Object.freeze({ inputSchema, outputSchema, readonly });
}

/** The common contract used by transports; business logic stays in Core and Runtime. */
export const RPC_METHODS = Object.freeze({
  "daemon.status": contract(emptyInput, schemas.DaemonStatusOutputSchema, true),
  "daemon.stop": contract(emptyInput, z.object({ stopping: z.literal(true) }), false),
  "config.validate": contract(emptyInput, z.object({ valid: z.literal(true) }), true),
  "config.show": contract(emptyInput, schemas.ConfigStatusSchema, true),
  "workflow.status": contract(emptyInput, schemas.WorkflowStatusOutputSchema, true),
  "workflow.metrics": contract(schemas.WorkflowMetricsInputSchema.default({}), schemas.WorkflowMetricsOutputSchema, true),
  "gc": contract(schemas.GcInputSchema.default({}), schemas.GcOutputSchema, false),
  "task.create": contract(schemas.TaskCreateInputSchema, schemas.TaskRecordSchema, false),
  "task.get": contract(schemas.TaskGetInputSchema, schemas.TaskRecordSchema, true),
  "task.list": contract(schemas.TaskListInputSchema.default({}), schemas.TaskRecordSchema.array(), true),
  "task.update": contract(schemas.TaskUpdateInputSchema, schemas.TaskRecordSchema, false),
  "task.automation": contract(schemas.TaskAutomationInputSchema, schemas.TaskRecordSchema, false),
  "task.redo": contract(schemas.TaskRedoInputSchema, schemas.TaskRecordSchema, false),
  "task.dep.add": contract(schemas.TaskDepAddInputSchema, schemas.TaskDependencyRecordSchema, false),
  "task.dep.remove": contract(schemas.TaskDepRemoveInputSchema, z.object({ taskId: z.string(), dependsOnTaskId: z.string(), depStage: DependencyStageSchema.nullable(), removed: z.number().int().nonnegative() }), false),
  "task.dep.list": contract(schemas.TaskDepListInputSchema.default({}), schemas.TaskDependencyRecordSchema.array(), true),
  "task.dep.check": contract(schemas.TaskDepCheckInputSchema, schemas.TaskDependencyCheckOutputSchema, true),
  "task.prepare": contract(schemas.TaskPrepareInputSchema, schemas.AgentRunRecordSchema, false),
  "task.preparation.get": contract(schemas.TaskGetInputSchema, schemas.TaskPreparationRecordSchema.nullable(), true),
  "task.validate": contract(schemas.TaskValidateInputSchema, schemas.TaskValidationOutputSchema, false),
  "scheduler.start": contract(emptyInput, schemas.SchedulerStateOutputSchema, false),
  "scheduler.pause": contract(emptyInput, schemas.SchedulerStateOutputSchema, false),
  "scheduler.status": contract(emptyInput, schemas.SchedulerStateOutputSchema, true),
  "scheduler.tick": contract(emptyInput, schemas.SchedulerTickOutputSchema, false),
  "completion.list": contract(schemas.CompletionListInputSchema.default({}), schemas.CompletionBufferEntrySchema.array(), true),
  "snapshot.create": contract(schemas.SnapshotCreateInputSchema, schemas.SnapshotRecordSchema, false),
  "snapshot.get": contract(schemas.SnapshotGetInputSchema, schemas.SnapshotRecordSchema, true),
  "snapshot.list": contract(schemas.SnapshotListInputSchema.default({}), schemas.SnapshotRecordSchema.array(), true),
  "artifact.register": contract(schemas.ArtifactRegisterInputSchema, schemas.ArtifactRecordSchema, false),
  "artifact.list": contract(schemas.ArtifactListInputSchema.default({}), schemas.ArtifactRecordSchema.array(), true),
  "run.spawn": contract(schemas.RunSpawnInputSchema, schemas.AgentRunRecordSchema, false),
  "run.status": contract(schemas.RunStatusInputSchema, schemas.AgentRunRecordSchema, true),
  "run.list": contract(schemas.RunListInputSchema.default({}), schemas.AgentRunRecordSchema.array(), true),
  "run.cancel": contract(schemas.RunCancelInputSchema, schemas.AgentRunRecordSchema, false),
  "qa.submit": contract(schemas.QaSubmitInputSchema, schemas.QaSubmitOutputSchema, false),
  "qa.get": contract(schemas.QaGetInputSchema, schemas.QARunRecordSchema, true),
  "qa.list": contract(schemas.QaListInputSchema.default({}), schemas.QARunRecordSchema.array(), true),
  "integration.request": contract(schemas.IntegrationRequestInputSchema, schemas.IntegrationRecordSchema, false),
  "integration.get": contract(schemas.IntegrationGetInputSchema, schemas.IntegrationRecordSchema, true),
  "integration.list": contract(schemas.IntegrationListInputSchema.default({}), schemas.IntegrationRecordSchema.array(), true),
  "integration.approve": contract(schemas.IntegrationApproveInputSchema, schemas.IntegrationRecordSchema, false),
  "integration.prerequisites": contract(schemas.IntegrationGetInputSchema, schemas.IntegrationPrerequisitesOutputSchema, true),
  // Cursor-bearing reads may advance durable state; event.wait is separately read-only.
  "event.read": contract(schemas.EventReadInputSchema.default({}), schemas.EventReadOutputSchema, false),
  "event.wait": contract(schemas.EventWaitInputSchema.default({}), schemas.EventWaitOutputSchema, true),
});

export type RpcMethod = keyof typeof RPC_METHODS;
type StrictEmpty<I> = I extends object ? keyof I extends never ? Record<string, never> : I : I;
export type RpcInput<M extends RpcMethod> = StrictEmpty<z.input<(typeof RPC_METHODS)[M]["inputSchema"]>>;
export type RpcParsedInput<M extends RpcMethod> = z.output<(typeof RPC_METHODS)[M]["inputSchema"]>;
export type RpcOutput<M extends RpcMethod> = z.output<(typeof RPC_METHODS)[M]["outputSchema"]>;
export interface RpcContext { signal?: AbortSignal }
export type RpcHandlers = { [M in RpcMethod]: (input: RpcParsedInput<M>, context?: RpcContext) => RpcOutput<M> | Promise<RpcOutput<M>> };
export type RpcCallArgs<M extends RpcMethod> = {} extends RpcInput<M> ? [params?: RpcInput<M>, timeoutMs?: number] : [params: RpcInput<M>, timeoutMs?: number];

export function isRpcMethod(method: string): method is RpcMethod {
  return Object.prototype.hasOwnProperty.call(RPC_METHODS, method);
}

/** JSON projection for frontends; keep Zod and its version inside Protocol. */
export function rpcInputJsonSchema(method: RpcMethod) {
  return zodToJsonSchema(RPC_METHODS[method].inputSchema as z.ZodTypeAny, { $refStrategy: "none" });
}
export function parseRpcInput<M extends RpcMethod>(method: M, input: unknown): RpcParsedInput<M> {
  const result = RPC_METHODS[method].inputSchema.safeParse(input);
  if (!result.success) throw toIssueQError(result.error);
  return result.data as RpcParsedInput<M>;
}
export function parseRpcOutput<M extends RpcMethod>(method: M, output: unknown): RpcOutput<M> {
  const result = RPC_METHODS[method].outputSchema.safeParse(output);
  if (!result.success) throw new IssueQError("INTERNAL_ERROR", `RPC ${method} returned an invalid result`, { method, issues: result.error.issues });
  return result.data as RpcOutput<M>;
}
