import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";

export interface McpClientOptions {
  child: ChildProcess;
  pidFile?: string;
}

export interface ClosedInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

type Json = Record<string, unknown>;

interface Waiter {
  predicate: (message: Json) => boolean;
  resolve: (message: Json) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A streaming stdio client for E2E tests against `ai mcp`. */
export function mcpClient({ child, pidFile }: McpClientOptions) {
  const messages: Json[] = [];
  const waiters = new Set<Waiter>();
  let buffer = "";
  let stderr = "";
  let exited = false;
  let exitInfo: ClosedInfo = { code: null, signal: null };

  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Json;
      messages.push(message);
      for (const waiter of waiters) {
        if (!waiter.predicate(message)) continue;
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(message);
      }
    }
  });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  const closed = new Promise<ClosedInfo>((resolve) => {
    child.once("close", (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.reject(
          new Error("MCP client closed before the message arrived")
        );
      }
      resolve(exitInfo);
    });
  });

  function waitFor(
    predicate: (message: Json) => boolean,
    timeoutMs = 5000
  ): Promise<Json> {
    for (const message of messages) {
      if (predicate(message)) return Promise.resolve(message);
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          waiters.delete(waiter);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms; messages seen: ${JSON.stringify(messages)}`
            )
          );
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      waiters.add(waiter);
    });
  }

  function send(message: unknown) {
    child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  function write(text: string) {
    child.stdin!.write(text);
  }

  function response(
    id: string | number | null,
    timeoutMs = 5000
  ): Promise<Json> {
    return waitFor(
      (message) =>
        message.id === id && ("result" in message || "error" in message),
      timeoutMs
    );
  }

  function end() {
    child.stdin!.end();
  }

  function childPids(): number[] {
    if (!pidFile) return [];
    return readFileSync(pidFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(Number);
  }

  return {
    child,
    messages,
    stderr: () => stderr,
    waitFor,
    response,
    send,
    write,
    end,
    closed,
    get exited() {
      return exited;
    },
    get exitInfo() {
      return exitInfo;
    },
    childPids,
  };
}
