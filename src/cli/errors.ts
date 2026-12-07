import {
  BudgetError,
  CursorError,
  ExposureRedactedError,
  GuardError,
  IdentifierError,
  IllFormedStringError,
  ImportError,
  MemoryNotFoundError,
  MemoryRedactedError,
  MemoryStateError,
  OpConflictError,
  PlanChangedError,
  ProvenanceError,
  ScopeDeniedError,
  SourceChangedError,
  SummarySupersedeError,
} from "../errors.js";
import {
  StoreBusyError,
  StoreFileModeError,
  StoreFileOwnerError,
  StoreFileTypeError,
  StoreUnverifiedError,
} from "../sqlite/database.js";
import { WalScrubError } from "../sqlite/index.js";
import { SchemaTooNewError } from "../sqlite/migrations.js";

/** 1: refused. 2: usage. 3: store error. */
export type ExitCode = 1 | 2 | 3;

/** Every error code the CLI prints, with its exit code. docs/CLI.md lists exactly these. */
export const ERROR_CODES = {
  usage: 2,
  "no-scope": 2,
  "bad-scope": 2,
  "invalid-argument": 2,
  "unsafe-runtime-env": 2,
  guard: 1,
  "input-timeout": 1,
  "owner-confirmation-required": 1,
  provenance: 1,
  "scope-denied": 1,
  "not-found": 1,
  "memory-state": 1,
  "summary-supersede": 1,
  "op-conflict": 1,
  budget: 1,
  "source-changed": 1,
  "plan-changed": 1,
  redacted: 1,
  import: 1,
  "no-store": 3,
  "schema-too-new": 3,
  "store-file": 3,
  "store-unverified": 3,
  "store-busy": 3,
  "wal-scrub": 3,
  integrity: 3,
  store: 3,
  internal: 3,
} as const satisfies Record<string, ExitCode>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** An error the CLI reports: a code, an optional rule, and a message that never echoes input. */
export class CliError extends Error {
  override readonly name = "CliError";
  readonly code: ErrorCode;
  readonly rule: string | undefined;

  constructor(code: ErrorCode, message: string, rule?: string) {
    super(message);
    this.code = code;
    this.rule = rule;
  }

  get exit(): ExitCode {
    return ERROR_CODES[this.code];
  }
}

export const usage = (rule: string, message: string) => new CliError("usage", message, rule);

/** System error codes that mean the store's files could not be reached. */
const FILE_ERRORS = new Set(["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EISDIR", "EROFS", "ENOSPC"]);

type SimpleError = readonly [abstract new (...args: never[]) => Error, ErrorCode, string?];

const SIMPLE_ERRORS: readonly SimpleError[] = [
  [MemoryNotFoundError, "not-found"],
  [SummarySupersedeError, "summary-supersede"],
  [OpConflictError, "op-conflict"],
  [BudgetError, "budget"],
  [SourceChangedError, "source-changed"],
  [PlanChangedError, "plan-changed"],
  [MemoryRedactedError, "redacted"],
  [ExposureRedactedError, "redacted"],
  [SchemaTooNewError, "schema-too-new"],
  [StoreFileModeError, "store-file", "mode"],
  [StoreFileOwnerError, "store-file", "owner"],
  [StoreFileTypeError, "store-file", "type"],
  [StoreUnverifiedError, "store-unverified"],
  [StoreBusyError, "store-busy"],
  [WalScrubError, "wal-scrub"],
  // The library refuses out-of-range arguments (a limit, a budget) with a RangeError.
  [RangeError, "invalid-argument"],
];

function dynamicMapping(error: unknown): readonly [ErrorCode, string] | undefined {
  if (error instanceof GuardError) return ["guard", error.rule];
  if (error instanceof ProvenanceError) return ["provenance", `${error.field}:${error.rule}`];
  if (error instanceof ScopeDeniedError) return ["scope-denied", error.access];
  if (error instanceof MemoryStateError) return ["memory-state", error.status];
  if (error instanceof ImportError) {
    return [
      "import",
      error.detail === undefined ? error.reason : `${error.reason}:${error.detail}`,
    ];
  }
  if (error instanceof CursorError) return ["invalid-argument", `cursor:${error.rule}`];
  if (error instanceof IdentifierError || error instanceof IllFormedStringError) {
    const rule = error instanceof IdentifierError ? error.rule : "ill-formed";
    return ["invalid-argument", `${error.field.replace(" ", "-")}:${rule}`];
  }
  return undefined;
}

/** Maps anything thrown to the error the CLI reports. Library messages never echo input. */
export function toCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const mapped = dynamicMapping(error);
  if (mapped !== undefined) return new CliError(mapped[0], (error as Error).message, mapped[1]);
  for (const [Ctor, code, rule] of SIMPLE_ERRORS) {
    if (error instanceof Ctor) return new CliError(code, error.message, rule);
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && (code.startsWith("ERR_SQLITE") || FILE_ERRORS.has(code))) {
    return new CliError("store", `store error: ${(error as Error).message}`);
  }
  return new CliError("internal", `internal error: ${String((error as Error)?.message ?? error)}`);
}
