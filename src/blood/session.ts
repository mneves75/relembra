import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { deepFreeze } from "../frozen.js";

/** Only a trusted launcher may choose the executable, database and schema. */
export type BloodStoreOptions = { readonly executable: string } & (
  | { readonly backend: "sqlite"; readonly home: string; readonly readOnly?: boolean }
  | { readonly backend: "postgres"; readonly url: string; readonly schema?: string }
);

export class BloodStoreError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Blood store: ${code}`);
    this.name = "BloodStoreError";
    this.code = code;
  }
}

function environment(options: BloodStoreOptions): NodeJS.ProcessEnv {
  if (!isAbsolute(options.executable)) throw new BloodStoreError("invalid-executable");
  if (options.backend === "sqlite" && isAbsolute(options.home)) {
    if (options.readOnly !== undefined && typeof options.readOnly !== "boolean") {
      throw new BloodStoreError("invalid-access");
    }
    return {
      RELEMBRA_BACKEND: "sqlite",
      RELEMBRA_HOME: options.home,
      ...(options.readOnly ? { RELEMBRA_SQLITE_ACCESS: "read-only" } : {}),
    };
  }
  if (options.backend === "postgres" && options.url) {
    return {
      RELEMBRA_BACKEND: "postgres",
      RELEMBRA_POSTGRES_URL: options.url,
      RELEMBRA_POSTGRES_SCHEMA: options.schema ?? "relembra",
    };
  }
  throw new BloodStoreError("invalid-destination");
}

export type StoreCall = <T>(op: string, args?: object) => Promise<T>;

// One request at a time. Losing the response to COMMIT does not imply rollback.
export async function start(options: BloodStoreOptions) {
  const child = spawn(options.executable, ["--store-stdio"], {
    env: environment(options),
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const received: string[] = [];
  let failed = false;
  let pending: PromiseWithResolvers<string> | undefined;
  function stop() {
    failed = true;
    pending?.reject(new BloodStoreError("disconnected"));
    if (child.exitCode === null && !child.killed) child.kill();
  }
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stdout.on("close", () => {
    if (pending) stop();
    else failed = true;
  });
  // Only LF delimits frames. Node's readline also splits on U+2028 and
  // U+2029, both valid characters in a stored JSON string.
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (!pending) return stop();
    const newline = chunk.indexOf("\n");
    if (newline < 0) {
      received.push(chunk);
      return;
    }
    if (newline !== chunk.length - 1) return stop();
    received.push(chunk.slice(0, newline));
    pending.resolve(received.join(""));
    pending = undefined;
    received.length = 0;
  });

  async function exchange<T>(op: string, args: object = {}): Promise<T> {
    if (failed || pending) throw new BloodStoreError("disconnected");
    const frame = op === "hello" ? "" : `${JSON.stringify({ op, args })}\n`;
    if (Buffer.byteLength(frame) > 64 * 1024 * 1024) throw new BloodStoreError("frame-too-large");
    const next = Promise.withResolvers<string>();
    pending = next;
    // VACUUM INTO owns a private staging directory until it finishes cleanup.
    const deadline = op === "backup" ? undefined : setTimeout(stop, 60_000);
    try {
      if (frame) child.stdin.write(frame);
      const result = JSON.parse(await next.promise);
      if (result?.ok === true && Object.hasOwn(result, "data")) {
        return deepFreeze(result.data ?? undefined);
      }
      if (
        result?.ok === false &&
        typeof result.code === "string" &&
        /^[a-z-]{1,48}$/.test(result.code)
      ) {
        throw new BloodStoreError(result.code);
      }
      throw new Error();
    } catch (error) {
      if (error instanceof BloodStoreError && error.code !== "disconnected") throw error;
      stop();
      throw new BloodStoreError(op === "commit" ? "commit-unknown" : "disconnected");
    } finally {
      clearTimeout(deadline);
    }
  }
  async function close(scrub: boolean) {
    try {
      if (scrub && !failed) await exchange("scrub");
    } finally {
      if (!failed) child.stdin.end();
      await closed;
    }
  }

  try {
    const hello = await exchange<{ protocol: number; runtime: string }>("hello");
    if (hello?.protocol !== 1 || typeof hello.runtime !== "string") {
      throw new BloodStoreError("incompatible-runtime");
    }
    return { request: exchange, close };
  } catch (error) {
    stop();
    await closed;
    throw error;
  }
}
