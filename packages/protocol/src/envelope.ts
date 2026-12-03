import { ZodError, z } from "zod";
import { ERROR_EXIT_CODE, ErrorCodeSchema, type ErrorCode } from "./enums.js";

export class IssueQError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "IssueQError";
    this.code = code;
    this.details = details;
  }

  get exitCode(): number {
    return ERROR_EXIT_CODE[this.code];
  }
}

export function toIssueQError(err: unknown): IssueQError {
  if (err instanceof IssueQError) {
    return err;
  }
  if (err instanceof ZodError) {
    const message = err.errors
      .map((e) => `${e.path.join(".") || "input"}: ${e.message}`)
      .join("; ");
    return new IssueQError("INVALID_INPUT", message, { issues: err.errors });
  }
  return new IssueQError(
    "INTERNAL_ERROR",
    err instanceof Error ? err.message : String(err),
  );
}

export const ErrorBodySchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.record(z.unknown()).optional(),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export const ResponseMetaSchema = z.object({
  timestamp: z.string(),
  seq: z.number().int().nonnegative().optional(),
});
export type ResponseMeta = z.infer<typeof ResponseMetaSchema>;

export interface OkEnvelope<T> {
  ok: true;
  data: T;
  meta: ResponseMeta;
}

export interface ErrEnvelope {
  ok: false;
  error: ErrorBody;
  meta: ResponseMeta;
}

export type ResponseEnvelope<T> = OkEnvelope<T> | ErrEnvelope;

export function okEnvelope<T>(data: T, seq?: number): OkEnvelope<T> {
  return {
    ok: true,
    data,
    meta: {
      timestamp: new Date().toISOString(),
      ...(seq !== undefined ? { seq } : {}),
    },
  };
}

export function errEnvelope(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ErrEnvelope {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
    meta: {
      timestamp: new Date().toISOString(),
    },
  };
}

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number().int(),
      message: z.string(),
      data: ErrorBodySchema.optional(),
    })
    .optional(),
});
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;
