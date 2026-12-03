import type { Readable, Writable } from "node:stream";

import {
  INVALID_PARAMS,
  INVALID_REQUEST,
  INTERNAL_ERROR,
  LIST_TTL_MS,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  ProtocolError,
  SERVER_BUSY,
  type RequestContext,
  type SessionState,
  discoverResult,
  idKey,
  isObject,
  isValidRequestId,
  markInitialized,
  negotiateInitialize,
  resolveRequestContext,
  wrapResult,
} from "./mcp-protocol.js";

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_IN_FLIGHT_TOOL_CALLS = 8;
export const PROGRESS_INTERVAL_MS = 1000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;

/** Grace period between SIGTERM and SIGKILL for a tool child process. */
export const KILL_GRACE_MS = 2000;

/** Abort reason used when the client cancels a request. */
export const CANCEL_CLIENT = "client";
/** Abort reason used when the server stops and abandons in-flight work. */
export const CANCEL_SHUTDOWN = "shutdown";

export type Frame = { kind: "line"; bytes: Buffer } | { kind: "oversize" };

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const MAX_PROGRESS_MESSAGE_SECONDS = Number.MAX_SAFE_INTEGER;

function stripCarriageReturn(bytes: Buffer): Buffer {
  return bytes.length > 0 && bytes[bytes.length - 1] === CARRIAGE_RETURN
    ? bytes.subarray(0, bytes.length - 1)
    : bytes;
}

function toFrame(bytes: Buffer): Frame {
  const trimmed = stripCarriageReturn(bytes);
  return trimmed.length > MAX_FRAME_BYTES
    ? { kind: "oversize" }
    : { kind: "line", bytes: trimmed };
}

/** Split a byte stream into newline-delimited frames and flag oversized ones. */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private discarding = false;

  push(chunk: Buffer | Uint8Array): Frame[] {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const frames: Frame[] = [];
    let start = 0;
    for (;;) {
      const newline = data.indexOf(NEWLINE, start);
      if (newline === -1) {
        this.append(data.subarray(start), frames);
        return frames;
      }
      const segment = data.subarray(start, newline);
      start = newline + 1;
      if (this.discarding) {
        this.discarding = false;
        continue;
      }
      const pending = this.chunks;
      const size = this.bufferedBytes + segment.length;
      this.chunks = [];
      this.bufferedBytes = 0;
      frames.push(
        pending.length === 0
          ? toFrame(segment)
          : toFrame(Buffer.concat([...pending, segment], size))
      );
    }
  }

  end(): Frame[] {
    const pending = this.chunks;
    const size = this.bufferedBytes;
    this.chunks = [];
    this.bufferedBytes = 0;
    if (this.discarding) {
      this.discarding = false;
      return [];
    }
    if (size === 0) return [];
    return [toFrame(Buffer.concat(pending))];
  }

  private append(rest: Buffer, frames: Frame[]) {
    if (this.discarding || rest.length === 0) return;
    // Keep one spare byte so a CRLF split across chunks still fits an exact-size frame.
    if (this.bufferedBytes + rest.length > MAX_FRAME_BYTES + 1) {
      this.chunks = [];
      this.bufferedBytes = 0;
      this.discarding = true;
      frames.push({ kind: "oversize" });
      return;
    }
    this.chunks.push(Buffer.from(rest));
    this.bufferedBytes += rest.length;
  }
}

export type InFlightKind = "tool" | "request";

export interface InFlightEntry {
  readonly id: string | number;
  readonly key: string;
  readonly kind: InFlightKind;
  readonly controller: AbortController;
  reason?: string;
}

/** Track in-flight requests by JSON-RPC id so duplicates and cancellations work. */
export class InFlightRegistry {
  private readonly entries = new Map<string, InFlightEntry>();

  register(id: string | number, kind: InFlightKind): InFlightEntry {
    const entry: InFlightEntry = {
      id,
      key: idKey(id),
      kind,
      controller: new AbortController(),
    };
    this.entries.set(entry.key, entry);
    return entry;
  }

  has(id: unknown): boolean {
    return isValidRequestId(id) && this.entries.has(idKey(id));
  }

  finish(entry: InFlightEntry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
  }

  cancel(id: unknown, reason: string): void {
    if (!isValidRequestId(id)) return;
    const entry = this.entries.get(idKey(id));
    if (!entry || entry.controller.signal.aborted) return;
    entry.reason = reason;
    entry.controller.abort(reason);
  }

  abortAll(reason: string): void {
    for (const entry of this.entries.values()) {
      if (entry.controller.signal.aborted) continue;
      entry.reason = reason;
      entry.controller.abort(reason);
    }
  }

  get toolCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.kind === "tool") count += 1;
    }
    return count;
  }

  get size(): number {
    return this.entries.size;
  }
}

export type ToolInfo = { name: string } & Record<string, unknown>;

export interface ToolCallContext extends RequestContext {
  signal: AbortSignal;
}

export type ToolHandler = (
  name: string,
  args: unknown,
  ctx: ToolCallContext
) => unknown | Promise<unknown>;

export type MethodHandler = (
  params: unknown,
  ctx: ToolCallContext
) => unknown | Promise<unknown>;

export interface McpServerOptions {
  /** Tools returned by `tools/list`. */
  tools?: readonly ToolInfo[];
  /** Names `tools/call` accepts; defaults to the names in `tools`. */
  toolNames?: readonly string[];
  callTool?: ToolHandler;
  capabilities?: Record<string, unknown>;
  instructions?: string;
  methods?: Record<string, MethodHandler>;
  input?: Readable;
  output?: Writable;
  maxInFlightToolCalls?: number;
  drainTimeoutMs?: number;
}

export interface McpServer {
  /** Resolves when stdin ends, the client shuts down, or `terminate` runs. */
  run(): Promise<void>;
  /** Abort in-flight work and stop writing responses permanently. */
  terminate(): void;
}

const BUILTIN_METHODS = new Set([
  "initialize",
  "server/discover",
  "ping",
  "shutdown",
  "tools/list",
  "tools/call",
]);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function settleWithin(
  tasks: Set<Promise<void>>,
  timeoutMs: number
): Promise<void> {
  if (tasks.size === 0) return;
  const settled = Promise.allSettled(tasks).then(() => undefined);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    void settled.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Serve newline-delimited JSON-RPC over `input`/`output`, negotiating either the
 * legacy `initialize` handshake or the metadata-based modern requests.
 */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const maxInFlight = options.maxInFlightToolCalls ?? MAX_IN_FLIGHT_TOOL_CALLS;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const capabilities = options.capabilities ?? { tools: {} };
  const methods = options.methods;
  const session: SessionState = { modernSeen: false };
  const registry = new InFlightRegistry();
  const decoder = new FrameDecoder();
  const tasks = new Set<Promise<void>>();
  const progressTimers = new Set<ReturnType<typeof setInterval>>();
  let stopping = false;
  let terminating = false;
  let closed = false;
  let started = false;
  let resolveRun: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    resolveRun = resolve;
  });
  let draining: Promise<void> | undefined;

  const write = (message: unknown) => {
    if (terminating || closed) return;
    try {
      output.write(`${JSON.stringify(message)}\n`);
    } catch {
      // A closed pipe ends the session below; nothing useful to report here.
    }
  };

  const reply = (id: string | number, result: unknown) => {
    write({ jsonrpc: "2.0", id, result });
  };

  const replyError = (
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown
  ) => {
    write({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  };

  const replyProtocolError = (id: string | number, error: unknown) => {
    if (error instanceof ProtocolError) {
      replyError(id, error.code, error.message, error.data);
    } else {
      replyError(id, INTERNAL_ERROR, messageOf(error));
    }
  };

  const track = (
    id: string | number,
    ctx: RequestContext,
    kind: InFlightKind,
    label: string,
    invoke: (ctx: ToolCallContext) => unknown | Promise<unknown>
  ) => {
    const entry = registry.register(id, kind);
    const callCtx: ToolCallContext = {
      ...ctx,
      signal: entry.controller.signal,
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopProgress = () => {
      if (timer === undefined) return;
      clearInterval(timer);
      progressTimers.delete(timer);
      timer = undefined;
    };
    if (kind === "tool" && ctx.progressToken !== undefined) {
      let progress = 0;
      const interval = setInterval(() => {
        progress = Math.min(progress + 1, MAX_PROGRESS_MESSAGE_SECONDS);
        write({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: {
            progressToken: ctx.progressToken,
            progress,
            message: `Running ${label} (${progress}s)`,
          },
        });
      }, PROGRESS_INTERVAL_MS);
      interval.unref?.();
      timer = interval;
      progressTimers.add(interval);
      entry.controller.signal.addEventListener("abort", stopProgress, {
        once: true,
      });
    }
    const task = (async () => {
      let result: unknown;
      let failed = false;
      let failure: unknown;
      try {
        result = await invoke(callCtx);
      } catch (error) {
        failed = true;
        failure = error;
      }
      stopProgress();
      entry.controller.signal.removeEventListener("abort", stopProgress);
      registry.finish(entry);
      if (entry.reason === CANCEL_CLIENT) return;
      if (failed) replyError(id, INTERNAL_ERROR, messageOf(failure));
      else reply(id, wrapResult(ctx, result));
    })();
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };

  const startTool = (
    id: string | number,
    ctx: RequestContext,
    params: unknown
  ) => {
    const args = isObject(params) ? params : {};
    const name = args.name;
    if (typeof name !== "string") {
      replyError(
        id,
        INVALID_PARAMS,
        "Invalid params: tools/call requires a string name"
      );
      return;
    }
    const known = options.toolNames ?? options.tools?.map((tool) => tool.name);
    if (!options.callTool || (known && !known.includes(name))) {
      replyError(id, INVALID_PARAMS, `Unknown tool: ${name}`);
      return;
    }
    const callTool = options.callTool;
    track(id, ctx, "tool", name, (callCtx) =>
      callTool(name, args.arguments, callCtx)
    );
  };

  const stopReading = () => {
    if (stopping) return;
    stopping = true;
    input.off("data", onData);
    input.pause();
    // Pausing stdin inside its own data handler does not release the pipe, so
    // unref it explicitly to let the process exit after draining.
    (input as Readable & { unref?: () => void }).unref?.();
  };

  const finalize = () => {
    closed = true;
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("error", onEnd);
    input.off("close", onEnd);
    for (const timer of progressTimers) clearInterval(timer);
    progressTimers.clear();
  };

  const drain = (): Promise<void> => {
    if (draining) return draining;
    draining = (async () => {
      stopReading();
      await settleWithin(tasks, drainTimeoutMs);
      if (tasks.size > 0) {
        registry.abortAll(CANCEL_SHUTDOWN);
        await settleWithin(tasks, KILL_GRACE_MS + 1000);
      }
      finalize();
      resolveRun();
    })();
    return draining;
  };

  const handleOversize = () => {
    replyError(
      null,
      INVALID_REQUEST,
      `Request exceeds ${MAX_FRAME_BYTES} bytes`
    );
  };

  const handleNotification = (method: string, params: unknown) => {
    if (method === "notifications/cancelled") {
      const target = isObject(params) ? params.requestId : undefined;
      registry.cancel(target, CANCEL_CLIENT);
    } else if (method === "notifications/initialized") {
      markInitialized(session);
    }
  };

  const handleLine = (bytes: Buffer) => {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      replyError(null, PARSE_ERROR, "Parse error");
      return;
    }
    if (!text.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      replyError(null, PARSE_ERROR, "Parse error");
      return;
    }
    if (!isObject(message)) {
      replyError(null, INVALID_REQUEST, "Invalid Request");
      return;
    }

    const hasMethod = Object.hasOwn(message, "method");
    const hasOutcome = "result" in message || "error" in message;
    // Peer responses are never answered, whatever their id or version.
    if (!hasMethod && hasOutcome) return;

    const hasId = Object.hasOwn(message, "id");
    const rawId = message.id;
    const idValid = !hasId || isValidRequestId(rawId);
    const id = rawId as string | number;
    const echoId = hasId && idValid ? id : null;

    if (hasId && idValid && registry.has(id)) {
      replyError(
        null,
        INVALID_REQUEST,
        `Duplicate request id ${JSON.stringify(id)} is already in flight`,
        { requestId: id }
      );
      return;
    }
    if (hasMethod && hasOutcome) {
      replyError(echoId, INVALID_REQUEST, "Invalid Request");
      return;
    }
    if (message.jsonrpc !== "2.0" || !idValid) {
      replyError(echoId, INVALID_REQUEST, "Invalid Request");
      return;
    }
    if (!hasMethod) {
      replyError(echoId, INVALID_REQUEST, "Invalid Request");
      return;
    }
    const method = message.method;
    if (typeof method !== "string") {
      replyError(null, INVALID_REQUEST, "Invalid Request");
      return;
    }
    if (!hasId) {
      handleNotification(method, message.params);
      return;
    }

    let ctx: RequestContext;
    try {
      ctx = resolveRequestContext(session, method, message.params);
    } catch (error) {
      replyProtocolError(id, error);
      return;
    }

    const extraMethod =
      methods && Object.hasOwn(methods, method) ? methods[method] : undefined;
    if (!BUILTIN_METHODS.has(method) && !extraMethod) {
      replyError(id, METHOD_NOT_FOUND, "Method not found");
      return;
    }
    if (method === "tools/call" && registry.toolCount >= maxInFlight) {
      replyError(
        id,
        SERVER_BUSY,
        `Server busy: ${registry.toolCount} tool calls in flight`,
        { maxInFlightToolCalls: maxInFlight }
      );
      return;
    }

    switch (method) {
      case "initialize": {
        try {
          const params = isObject(message.params) ? message.params : undefined;
          reply(id, wrapResult(ctx, negotiateInitialize(session, params)));
        } catch (error) {
          replyProtocolError(id, error);
        }
        return;
      }
      case "server/discover": {
        reply(
          id,
          wrapResult(ctx, discoverResult(capabilities, options.instructions))
        );
        return;
      }
      case "ping": {
        reply(id, wrapResult(ctx, {}));
        return;
      }
      case "shutdown": {
        reply(id, wrapResult(ctx, {}));
        stopReading();
        void drain();
        return;
      }
      case "tools/list": {
        const tools = options.tools ?? [];
        reply(
          id,
          wrapResult(
            ctx,
            ctx.era === "modern"
              ? { tools, ttlMs: LIST_TTL_MS, cacheScope: "public" }
              : { tools }
          )
        );
        return;
      }
      case "tools/call": {
        startTool(id, ctx, message.params);
        return;
      }
    }
    if (extraMethod) {
      track(id, ctx, "request", method, (callCtx) =>
        extraMethod(message.params, callCtx)
      );
    }
  };

  function onData(chunk: Buffer | string) {
    if (stopping) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (const frame of decoder.push(bytes)) {
      if (stopping) return;
      if (frame.kind === "oversize") {
        handleOversize();
        continue;
      }
      handleLine(frame.bytes);
    }
  }

  const onEnd = () => {
    if (!stopping) {
      stopReading();
      for (const frame of decoder.end()) {
        if (frame.kind === "oversize") handleOversize();
        else handleLine(frame.bytes);
      }
    }
    void drain();
  };

  return {
    run() {
      if (!started) {
        started = true;
        if (!stopping) {
          input.on("data", onData);
          input.once("end", onEnd);
          input.once("error", onEnd);
          input.once("close", onEnd);
        }
      }
      return finished;
    },
    terminate() {
      if (terminating) return;
      terminating = true;
      stopReading();
      finalize();
      registry.abortAll(CANCEL_SHUTDOWN);
      resolveRun();
    },
  };
}
