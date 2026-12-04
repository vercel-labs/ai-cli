import { PassThrough } from "node:stream";

import { expect, test, vi } from "vitest";

import {
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  MODERN_PROTOCOL_VERSION,
  LIST_TTL_MS,
  serverInfo,
} from "./mcp-protocol.js";
import {
  CANCEL_CLIENT,
  CANCEL_SHUTDOWN,
  DEFAULT_DRAIN_TIMEOUT_MS,
  FrameDecoder,
  InFlightRegistry,
  KILL_GRACE_MS,
  MAX_FRAME_BYTES,
  MAX_IN_FLIGHT_TOOL_CALLS,
  PROGRESS_INTERVAL_MS,
  createMcpServer,
  type Frame,
  type McpServerOptions,
} from "./mcp-transport.js";

type Json = Record<string, unknown>;
type Predicate = (message: Json) => boolean;

const modernMeta = {
  [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
  [META_CLIENT_CAPABILITIES]: { roots: {} },
};

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(options: McpServerOptions = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const tools = options.tools ?? [{ name: "echo" }, { name: "slow" }];
  const server = createMcpServer({ input, output, tools, ...options });
  const messages: Json[] = [];
  let buffered = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffered += chunk;
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline === -1) break;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line.trim()) messages.push(JSON.parse(line) as Json);
    }
  });
  const run = server.run();
  let settled = false;
  void run.then(() => {
    settled = true;
  });

  async function waitUntil(check: () => boolean, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (check()) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `timed out after ${timeoutMs}ms; messages: ${JSON.stringify(messages)}`
        );
      }
      await delay(5);
    }
  }

  function waitFor(predicate: Predicate, timeoutMs = 3000): Promise<Json> {
    return waitUntil(() => messages.some(predicate), timeoutMs).then(
      () => messages.find(predicate)!
    );
  }

  return {
    input,
    output,
    server,
    messages,
    run,
    settled: () => settled,
    waitUntil,
    waitFor,
    send: (message: unknown) => input.write(`${JSON.stringify(message)}\n`),
    write: (text: string) => input.write(text),
    end: () => input.end(),
    count: (predicate: Predicate) => messages.filter(predicate).length,
  };
}

function callMessage(
  id: string | number,
  name: string,
  args: unknown = {},
  meta?: Json
) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  };
}

test("T1 FrameDecoder splits on newlines and strips one carriage return", () => {
  const frames = new FrameDecoder().push(
    Buffer.from('{"a":1}\r\n\n{"b":2}\n{"c":3}\r\r\n')
  );
  expect(frames).toEqual([
    { kind: "line", bytes: Buffer.from('{"a":1}') },
    { kind: "line", bytes: Buffer.from("") },
    { kind: "line", bytes: Buffer.from('{"b":2}') },
    { kind: "line", bytes: Buffer.from('{"c":3}\r') },
  ]);
});

test("T2 FrameDecoder reassembles chunks and flushes the final frame on end", () => {
  const decoder = new FrameDecoder();
  expect(decoder.push(Buffer.from('{"hel'))).toEqual([]);
  expect(decoder.push(Buffer.from('lo":1}'))).toEqual([]);
  expect(decoder.push(Buffer.from('\n{"tail":'))).toEqual([
    { kind: "line", bytes: Buffer.from('{"hello":1}') },
  ]);
  expect(decoder.push(Buffer.from("true}"))).toEqual([]);
  expect(decoder.end()).toEqual([
    { kind: "line", bytes: Buffer.from('{"tail":true}') },
  ]);
  expect(decoder.end()).toEqual([]);
});

test("T3 FrameDecoder enforces the byte limit and recovers on the next frame", () => {
  const expectLine = (frames: Frame[], length: number) => {
    expect(frames).toHaveLength(1);
    const frame = frames[0]!;
    expect(frame.kind).toBe("line");
    if (frame.kind !== "line") throw new Error("expected a line frame");
    expect(frame.bytes.length).toBe(length);
    expect(frame.bytes[0]).toBe(0x61);
    expect(frame.bytes[length - 1]).toBe(0x61);
  };
  const exact = Buffer.alloc(MAX_FRAME_BYTES, 0x61);
  expectLine(
    new FrameDecoder().push(Buffer.concat([exact, Buffer.from("\n")])),
    MAX_FRAME_BYTES
  );

  const split = new FrameDecoder();
  expect(split.push(exact.subarray(0, 10))).toEqual([]);
  expect(split.push(exact.subarray(10))).toEqual([]);
  expectLine(split.push(Buffer.from("\n")), MAX_FRAME_BYTES);

  // CRLF split across chunks: the body is exactly the limit and the CR arrives alone.
  const crlf = new FrameDecoder();
  expect(crlf.push(Buffer.concat([exact, Buffer.from("\r")]))).toEqual([]);
  const frames = crlf.push(Buffer.from('\n{"next":true}\n'));
  expect(frames).toHaveLength(2);
  expectLine(frames.slice(0, 1), MAX_FRAME_BYTES);
  expect(frames[1]).toEqual({
    kind: "line",
    bytes: Buffer.from('{"next":true}'),
  });

  // One byte over the limit is rejected, including when the CRLF is split.
  const over = new FrameDecoder();
  expect(over.push(Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61))).toEqual([]);
  expect(over.push(Buffer.from("\r\n"))).toEqual([{ kind: "oversize" }]);

  // An unterminated overflow is reported once, then reading resumes at the next frame.
  const unterminated = new FrameDecoder();
  expect(unterminated.push(Buffer.alloc(MAX_FRAME_BYTES + 2, 0x61))).toEqual([
    { kind: "oversize" },
  ]);
  expect(unterminated.push(Buffer.from('tail\n{"ok":true}\n'))).toEqual([
    { kind: "line", bytes: Buffer.from('{"ok":true}') },
  ]);
  expect(unterminated.end()).toEqual([]);

  const multibyte = Buffer.from("é".repeat(MAX_FRAME_BYTES / 2 + 1));
  expect(multibyte.length).toBeGreaterThan(MAX_FRAME_BYTES);
  expect(
    new FrameDecoder().push(Buffer.concat([multibyte, Buffer.from("\n")]))
  ).toEqual([{ kind: "oversize" }]);

  expect(MAX_FRAME_BYTES).toBe(4 * 1024 * 1024);
});

test("T4 decode failures reply -32700 with a null id and blank lines are ignored", async () => {
  const { input, messages, waitUntil } = harness();
  input.write(Buffer.from([0x22, 0xff, 0x22, 0x0a]));
  input.write(Buffer.from("{not json\n\n"));
  await waitUntil(() => messages.length === 2);
  await delay(50);
  expect(messages).toEqual([
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    },
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    },
  ]);
});

test("T5 invalid envelopes reply -32600 and echo only valid ids", async () => {
  const { messages, write, waitUntil } = harness();
  write('[{"jsonrpc":"2.0","id":1,"method":"ping"}]\n');
  write("42\n");
  write('"text"\n');
  write('{"jsonrpc":"1.0","id":7,"method":"ping"}\n');
  write('{"jsonrpc":"2.0","id":{},"method":"ping"}\n');
  write('{"jsonrpc":"2.0","id":1.5,"method":"ping"}\n');
  await waitUntil(() => messages.length === 6);
  expect(messages.map((message) => message.id)).toEqual([
    null,
    null,
    null,
    7,
    null,
    null,
  ]);
  for (const message of messages) {
    expect((message.error as Json).code).toBe(-32600);
  }
});

test("T6 client responses are ignored and method-less requests are rejected", async () => {
  const { messages, write, waitUntil } = harness();
  write('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  write('{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"x"}}\n');
  write('{"jsonrpc":"2.0","id":3}\n');
  write('{"jsonrpc":"2.0","id":4,"method":null}\n');
  await waitUntil(() => messages.length === 2);
  await delay(50);
  expect(messages.map((message) => message.id)).toEqual([3, null]);
  for (const message of messages) {
    expect((message.error as Json).code).toBe(-32600);
  }
});

test("T7 notifications never receive a reply", async () => {
  const { messages, write } = harness();
  write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  write(
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":99}}\n'
  );
  write('{"jsonrpc":"2.0","method":"notifications/other"}\n');
  await delay(100);
  expect(messages).toEqual([]);
});

test("T8 cancellation aborts the tool call and suppresses its reply", async () => {
  const started = deferred<AbortSignal>();
  const settled = deferred<void>();
  const { send, write, count } = harness({
    callTool: (_name, _args, ctx) => {
      started.resolve(ctx.signal);
      return new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          settled.resolve();
          resolve({
            isError: true,
            content: [{ type: "text", text: "aborted" }],
          });
        });
      });
    },
  });
  send(callMessage(1, "slow"));
  const signal = await started.promise;
  write(
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n'
  );
  await settled.promise;
  await delay(100);
  expect(signal.aborted).toBe(true);
  expect(signal.reason).toBe(CANCEL_CLIENT);
  expect(count((message) => message.id === 1)).toBe(0);
});

test("T9 cancellation ignores unknown and malformed request ids", async () => {
  const pending = deferred<void>();
  const { send, write, waitFor } = harness({
    callTool: () =>
      pending.promise.then(() => ({
        content: [{ type: "text", text: "done" }],
      })),
  });
  send(callMessage(1, "slow"));
  write(
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"1"}}\n'
  );
  write(
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":{}}}\n'
  );
  write('{"jsonrpc":"2.0","method":"notifications/cancelled"}\n');
  pending.resolve();
  const reply = await waitFor((message) => message.id === 1);
  expect(reply.result).toEqual({ content: [{ type: "text", text: "done" }] });
});

test("T10 duplicate in-flight ids are rejected without clobbering the original", async () => {
  const pending = deferred<void>();
  const { send, write, waitFor, waitUntil, count, messages } = harness({
    callTool: () =>
      pending.promise.then(() => ({
        content: [{ type: "text", text: "done" }],
      })),
  });
  send(callMessage(1, "slow"));
  send(callMessage(1, "slow"));
  const duplicate = await waitFor(
    (message) => message.id === null && message.error !== undefined
  );
  expect(duplicate.error).toEqual({
    code: -32600,
    message: "Duplicate request id 1 is already in flight",
    data: { requestId: 1 },
  });

  // A malformed reuse of the in-flight id is refused instead of echoing id 1.
  write('{"jsonrpc":"1.0","id":1,"method":"tools/call"}\n');
  await waitUntil(
    () =>
      count((message) => message.id === null && message.error !== undefined) ===
      2
  );
  const reuse = messages.filter(
    (message) => message.id === null && message.error !== undefined
  )[1];
  expect(reuse?.error).toMatchObject({ code: -32600, data: { requestId: 1 } });

  send(callMessage("1", "slow"));
  pending.resolve();
  const replies = await Promise.all([
    waitFor((message) => message.id === 1 && message.result !== undefined),
    waitFor((message) => message.id === "1" && message.result !== undefined),
  ]);
  expect(replies.map((reply) => reply.id)).toEqual([1, "1"]);
});

test("T11 request context errors reply with the request id", async () => {
  const { send, waitFor } = harness();
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: [],
  });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "server/discover",
    params: {},
  });
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
    params: {
      _meta: {
        [META_PROTOCOL_VERSION]: "2025-11-25",
        [META_CLIENT_CAPABILITIES]: {},
      },
    },
  });
  const first = await waitFor((message) => message.id === 1);
  const second = await waitFor((message) => message.id === 2);
  const third = await waitFor((message) => message.id === 3);
  expect(first.error).toEqual({
    code: -32602,
    message: "params must be an object",
  });
  expect(second.error).toEqual({
    code: -32602,
    message: `Missing required _meta field: ${META_PROTOCOL_VERSION}`,
  });
  expect(third.error).toMatchObject({
    code: -32022,
    data: { requested: "2025-11-25" },
  });
});

test("T12 unknown methods reply -32601", async () => {
  const { send, waitFor } = harness();
  send({ jsonrpc: "2.0", id: 1, method: "resources/list" });
  const reply = await waitFor((message) => message.id === 1);
  expect(reply.error).toEqual({
    code: -32601,
    message: "Method not found",
  });
});

test("T13 tool calls over the limit reply -32000 with the limit", async () => {
  const pending = deferred<void>();
  const { send, messages, waitFor, waitUntil, count } = harness({
    maxInFlightToolCalls: 2,
    callTool: () =>
      pending.promise.then(() => ({
        content: [{ type: "text", text: "done" }],
      })),
  });
  send(callMessage(1, "slow"));
  send(callMessage(2, "slow"));
  send(callMessage(3, "slow"));
  const busy = await waitFor((message) => message.id === 3);
  expect(busy.error).toEqual({
    code: -32000,
    message: "Server busy: 2 tool calls in flight",
    data: { maxInFlightToolCalls: 2 },
  });
  pending.resolve();
  await waitUntil(
    () =>
      messages.filter((message) => message.result !== undefined).length === 2
  );
  expect(
    count((message) => message.id === 3 && message.result !== undefined)
  ).toBe(0);
  expect(MAX_IN_FLIGHT_TOOL_CALLS).toBe(8);
});

test("T14 initialize negotiates synchronously before later frames", async () => {
  const { write, waitFor, messages } = harness();
  write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n${JSON.stringify(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "ping",
      }
    )}\n${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`
  );
  await waitFor((message) => message.id === 3);
  expect(messages.map((message) => message.id)).toEqual([1, 2, 3]);
  expect(messages[0]!.result).toEqual({
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
    serverInfo: serverInfo(),
  });
  expect(messages[1]!.result).toEqual({});
  expect(messages[2]!.result).toEqual({
    tools: [{ name: "echo" }, { name: "slow" }],
  });
});

test("T15 modern requests add result metadata and cache hints", async () => {
  const { send, waitFor } = harness();
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "server/discover",
    params: { _meta: modernMeta },
  });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "ping",
    params: { _meta: modernMeta },
  });
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
    params: { _meta: modernMeta },
  });
  const discover = await waitFor((message) => message.id === 1);
  const ping = await waitFor((message) => message.id === 2);
  const list = await waitFor((message) => message.id === 3);
  const discovered = discover.result as Json;
  expect(discovered.resultType).toBe("complete");
  expect(discovered.supportedVersions).toEqual([
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
  ]);
  expect(discovered.capabilities).toEqual({ tools: {} });
  expect(discovered.ttlMs).toBe(3_600_000);
  expect(discovered.cacheScope).toBe("public");
  expect(discovered._meta).toEqual({ [META_SERVER_INFO]: serverInfo() });
  expect(ping.result).toEqual({
    resultType: "complete",
    _meta: { [META_SERVER_INFO]: serverInfo() },
  });
  expect(list.result).toEqual({
    tools: [{ name: "echo" }, { name: "slow" }],
    ttlMs: LIST_TTL_MS,
    cacheScope: "public",
    resultType: "complete",
    _meta: { [META_SERVER_INFO]: serverInfo() },
  });
});

test("T16 legacy tools/list keeps the plain result shape", async () => {
  const { send, waitFor } = harness();
  send({ jsonrpc: "2.0", id: 1, method: "initialize" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const list = await waitFor((message) => message.id === 2);
  expect(list.result).toEqual({ tools: [{ name: "echo" }, { name: "slow" }] });
});

test("T17 unknown tools reply -32602 and tool results pass through", async () => {
  const { send, waitFor } = harness({
    callTool: (name) => ({ content: [{ type: "text", text: `ran ${name}` }] }),
  });
  send(callMessage(1, "nope"));
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });
  send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: { nested: "secret" } },
  });
  send(callMessage(3, "echo"));
  const missing = await waitFor((message) => message.id === 1);
  const nameless = await waitFor((message) => message.id === 2);
  const objectName = await waitFor((message) => message.id === 4);
  const ran = await waitFor((message) => message.id === 3);
  expect(missing.error).toEqual({
    code: -32602,
    message: "Unknown tool: nope",
  });
  const invalidName = {
    code: -32602,
    message: "Invalid params: tools/call requires a string name",
  };
  expect(nameless.error).toEqual(invalidName);
  expect(objectName.error).toEqual(invalidName);
  expect(ran.result).toEqual({ content: [{ type: "text", text: "ran echo" }] });
});

test("T18 shutdown replies at once, drains in-flight work, then stops reading", async () => {
  const pending = deferred<void>();
  const { send, run, waitFor, count } = harness({
    callTool: () =>
      pending.promise.then(() => ({
        content: [{ type: "text", text: "late" }],
      })),
  });
  send(callMessage(1, "slow"));
  await delay(20);
  send({ jsonrpc: "2.0", id: 2, method: "shutdown" });
  const shutdown = await waitFor((message) => message.id === 2);
  expect(shutdown.result).toEqual({});
  send({ jsonrpc: "2.0", id: 3, method: "ping" });
  pending.resolve();
  await waitFor((message) => message.id === 1);
  await run;
  await delay(50);
  expect(count((message) => message.id === 3)).toBe(0);
});

test("T19 EOF drain waits for in-flight tool calls", async () => {
  const pending = deferred<void>();
  const { send, end, run, settled, waitFor } = harness({
    callTool: () =>
      pending.promise.then(() => ({
        content: [{ type: "text", text: "late" }],
      })),
  });
  send(callMessage(1, "slow"));
  await delay(20);
  end();
  await delay(50);
  expect(settled()).toBe(false);
  pending.resolve();
  const reply = await waitFor((message) => message.id === 1);
  expect(reply.result).toEqual({ content: [{ type: "text", text: "late" }] });
  await run;
  expect(settled()).toBe(true);
});

test("T20 drain timeout aborts remaining work and still replies", async () => {
  const started = deferred<AbortSignal>();
  const { send, end, run, waitFor } = harness({
    drainTimeoutMs: 20,
    callTool: (_name, _args, ctx) => {
      started.resolve(ctx.signal);
      return new Promise((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () =>
          reject(new Error("aborted"))
        );
      });
    },
  });
  send(callMessage(1, "slow"));
  const signal = await started.promise;
  end();
  const reply = await waitFor((message) => message.id === 1, 4000);
  expect(signal.reason).toBe(CANCEL_SHUTDOWN);
  expect(reply.error).toEqual({ code: -32603, message: "aborted" });
  await run;
  expect(KILL_GRACE_MS + 1000).toBe(3000);
  expect(DEFAULT_DRAIN_TIMEOUT_MS).toBe(30_000);
});

test("T21 tool calls with a progress token stream progress notifications", async () => {
  const { send, waitFor } = harness({
    callTool: async () => {
      await delay(PROGRESS_INTERVAL_MS + 200);
      return { content: [{ type: "text", text: "slow done" }] };
    },
  });
  send(callMessage(1, "slow", {}, { progressToken: "p-1" }));
  const progress = await waitFor(
    (message) => message.method === "notifications/progress",
    4000
  );
  expect(progress).toEqual({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken: "p-1",
      progress: 1,
      message: `Running slow (1s)`,
    },
  });
  const reply = await waitFor((message) => message.id === 1, 4000);
  expect(reply.result).toEqual({
    content: [{ type: "text", text: "slow done" }],
  });
});

test("T22 terminate aborts work, stops writes, and resolves run", async () => {
  const started = deferred<AbortSignal>();
  const { send, server, run, messages } = harness({
    callTool: (_name, _args, ctx) => {
      started.resolve(ctx.signal);
      return new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () =>
          resolve({ content: [{ type: "text", text: "aborted" }] })
        );
      });
    },
  });
  send(callMessage(1, "slow"));
  const signal = await started.promise;
  server.terminate();
  await run;
  send({ jsonrpc: "2.0", id: 2, method: "ping" });
  await delay(100);
  expect(signal.aborted).toBe(true);
  expect(signal.reason).toBe(CANCEL_SHUTDOWN);
  expect(messages).toEqual([]);
});

test("T23 handler failures reply -32603 and ids free up after settling", async () => {
  let attempt = 0;
  const { send, waitFor } = harness({
    callTool: () => {
      attempt += 1;
      if (attempt === 1) throw new Error("boom");
      return { content: [{ type: "text", text: "ok" }] };
    },
  });
  send(callMessage(1, "echo"));
  const failed = await waitFor((message) => message.id === 1);
  expect(failed.error).toEqual({ code: -32603, message: "boom" });
  send(callMessage(1, "echo"));
  const retried = await waitFor(
    (message) => message.id === 1 && message.result !== undefined
  );
  expect(retried.result).toEqual({ content: [{ type: "text", text: "ok" }] });
});

test("T24 the registry tracks tools and falsy ids survive a round trip", async () => {
  const registry = new InFlightRegistry();
  const first = registry.register(0, "tool");
  const second = registry.register("", "request");
  expect(registry.size).toBe(2);
  expect(registry.toolCount).toBe(1);
  expect(registry.has(0)).toBe(true);
  expect(registry.has("0")).toBe(false);
  expect(registry.has(null)).toBe(false);
  registry.cancel(1, CANCEL_CLIENT);
  registry.cancel("missing", CANCEL_CLIENT);
  expect(first.controller.signal.aborted).toBe(false);
  registry.cancel(0, CANCEL_CLIENT);
  expect(first.reason).toBe(CANCEL_CLIENT);
  expect(first.controller.signal.aborted).toBe(true);
  registry.finish(first);
  expect(registry.toolCount).toBe(0);
  registry.abortAll(CANCEL_SHUTDOWN);
  expect(second.reason).toBe(CANCEL_SHUTDOWN);

  const { write, waitFor } = harness();
  write('{"jsonrpc":"2.0","id":0,"method":"ping"}\r\n');
  write('{"jsonrpc":"2.0","id":"","method":"ping"}\r\n');
  const zero = await waitFor((message) => message.id === 0);
  const empty = await waitFor((message) => message.id === "");
  expect(zero.result).toEqual({});
  expect(empty.result).toEqual({});
});

test("T25 mixed envelopes are rejected and peer responses are ignored", async () => {
  const { messages, write, waitUntil } = harness();
  write('{"jsonrpc":"2.0","id":1,"method":"ping","result":{}}\n');
  write(
    '{"jsonrpc":"2.0","id":2,"method":"ping","error":{"code":-32601,"message":"x"}}\n'
  );
  write(
    '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"peer"}}\n'
  );
  write('{"jsonrpc":"2.0","error":{"code":-32603,"message":"peer"}}\n');
  write('{"jsonrpc":"2.0","result":{}}\n');
  write('{"jsonrpc":"1.0","id":null,"result":{}}\n');
  await waitUntil(() => messages.length === 2);
  await delay(50);
  expect(messages).toEqual([
    {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32600, message: "Invalid Request" },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32600, message: "Invalid Request" },
    },
  ]);
});

test("T26 cancellation clears the progress timer before the handler settles", async () => {
  const settle = deferred<void>();
  const { send, write, count, waitFor } = harness({
    callTool: (_name, _args, ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          settle.promise.then(() => resolve({ content: [] }));
        });
      }),
  });
  send(callMessage(1, "slow", {}, { progressToken: "p" }));
  await waitFor((message) => message.method === "notifications/progress", 3000);
  write(
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n'
  );
  await delay(PROGRESS_INTERVAL_MS + 300);
  expect(count((message) => message.method === "notifications/progress")).toBe(
    1
  );
  settle.resolve();
  await delay(100);
});

test("T27 a handler that ignores abort cannot write after run resolves", async () => {
  const release = deferred<void>();
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
  const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
  try {
    const { send, end, run, messages } = harness({
      drainTimeoutMs: 20,
      callTool: () =>
        release.promise.then(() => ({
          content: [{ type: "text", text: "late" }],
        })),
    });
    send(callMessage(1, "slow", {}, { progressToken: "late" }));
    await delay(50);
    end();
    await run;
    const before = messages.length;

    const progressTimers = setIntervalSpy.mock.calls
      .map((call, index) => ({
        delay: call[1],
        handle: setIntervalSpy.mock.results[index]!.value,
      }))
      .filter(({ delay }) => delay === PROGRESS_INTERVAL_MS);
    expect(progressTimers).toHaveLength(1);
    expect(clearIntervalSpy).toHaveBeenCalledWith(progressTimers[0]!.handle);

    release.resolve();
    await delay(PROGRESS_INTERVAL_MS + 200);
    expect(messages.length).toBe(before);
  } finally {
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  }
});
