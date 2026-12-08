import type { ErrorCode } from "@danzz/contracts";

export class DesktopRuntimeError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "DesktopRuntimeError";
    this.code = code;
    this.retryable = retryable;
  }
}
