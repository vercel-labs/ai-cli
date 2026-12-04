import type { ChildProcess } from "node:child_process";

import { describe, expect, test, vi } from "vitest";

import {
  DISCOVER_TTL_MS,
  LIST_TTL_MS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  MODERN_PROTOCOL_VERSION,
} from "../lib/mcp-protocol.js";
import { createProgram } from "../program.js";
import { mcpClient } from "../test/mcp-client.js";
import { mediaFixture } from "../test/media.js";
import {
  buildTools,
  EXCLUDED_COMMANDS,
  HIDDEN_OPTIONS,
  killChild,
  parseDrainTimeout,
  PROFILES,
  toolArgv,
  TOOL_OVERRIDES,
  toolResult,
} from "./mcp.js";

const fixture = mediaFixture();
const definition = createProgram().definition();
const tools = buildTools(definition);
const choice = { id: "pick", type: "choice", question: "Which?" };

function run(overrides: Partial<Parameters<typeof toolResult>[0]>) {
  return toolResult({
    code: 0,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    timeoutMs: 250,
    ...overrides,
  });
}

describe("parseDrainTimeout", () => {
  test("accepts only trimmed decimal integers within range", () => {
    const write = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      expect(parseDrainTimeout(undefined)).toBe(30_000);
      expect(parseDrainTimeout("   ")).toBe(30_000);
      expect(write).not.toHaveBeenCalled();

      expect(parseDrainTimeout("0")).toBe(0);
      expect(parseDrainTimeout("500")).toBe(500);
      expect(parseDrainTimeout(" 500 ")).toBe(500);
      expect(parseDrainTimeout("2147483647")).toBe(2_147_483_647);
      expect(write).not.toHaveBeenCalled();

      for (const invalid of ["-1", "abc", "2147483648", "1e3", "+5", "500ms"]) {
        expect(parseDrainTimeout(invalid)).toBe(30_000);
      }
      expect(write).toHaveBeenCalledTimes(6);
      expect(write).toHaveBeenCalledWith(
        'Ignoring AI_CLI_MCP_DRAIN_TIMEOUT_MS="-1"; expected an integer from 0 to 2147483647\n'
      );
    } finally {
      write.mockRestore();
    }
  });
});

test.skipIf(process.platform === "win32")(
  "killChild coalesces cleanup for one child",
  async () => {
    const kill = vi
      .spyOn(process, "kill")
      .mockImplementation((_pid, signal) => {
        if (signal === 0) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
        return true;
      });
    try {
      const child = {
        pid: 2_147_483_646,
        exitCode: 0,
        signalCode: null,
        once: () => child,
        off: () => child,
      } as unknown as ChildProcess;
      const first = killChild(child);
      const second = killChild(child);
      expect(second).toBe(first);
      await first;
      const signals = kill.mock.calls.filter(([, sig]) => sig !== 0);
      expect(signals).toHaveLength(1);
      expect(signals[0]).toEqual([-2_147_483_646, "SIGTERM"]);
    } finally {
      kill.mockRestore();
    }
  }
);

describe("toolArgv", () => {
  test("encodes typed inputs as CLI argv", () => {
    expect(
      toolArgv(tools, "text", {
        prompt: "hi",
        system: "--version",
        image: ["a.png", "b.png"],
      })
    ).toEqual({
      argv: [
        "text",
        "hi",
        "--json",
        "--image=a.png",
        "--image=b.png",
        "--system=--version",
      ],
    });
    expect(
      toolArgv(tools, "video_start", {
        output: "op.json",
        generateAudio: false,
      })
    ).toEqual({
      argv: ["video", "start", "--output=op.json", "--no-generate-audio"],
    });
  });

  test("encodes decide questions as flags and state as stdin", () => {
    expect(
      toolArgv(tools, "decide", {
        questions: [{ ...choice, choices: ["a", "b"] }],
        state: "x",
      })
    ).toEqual({
      argv: ["decide", "--choice=pick=Which?", "--choices=pick=a,b"],
      stdin: "x",
    });
    expect(
      toolArgv(tools, "decide", {
        questions: [{ id: "ok", type: "boolean", question: "Ok?" }],
        images: ["a.png", "b.png"],
      })
    ).toEqual({
      argv: ["decide", "--images=a.png", "--images=b.png", "--boolean=ok=Ok?"],
      stdin: "",
    });
  });

  test("rejects input the CLI would misread", () => {
    expect(toolArgv(tools, "text", { foo: 1 })).toEqual({
      error: expect.stringMatching(
        /^unknown argument 'foo' for text; valid: prompt, /
      ),
    });
    expect(toolArgv(tools, "text", { prompt: "-rf" })).toEqual({
      error: `argument 'prompt' must not start with "-"`,
    });
    expect(toolArgv(tools, "models", { extraArgs: "" })).toEqual({
      error: "argument 'extraArgs' must be an array of strings",
    });
    for (const output of [undefined, ""]) {
      expect(toolArgv(tools, "video_start", { output })).toEqual({
        error: "missing required argument 'output' for video_start",
      });
    }
    expect(
      toolArgv(tools, "decide", {
        questions: [{ ...choice, choices: ["a,b", "c"] }],
      })
    ).toHaveProperty("error");
    for (const extraArgs of [
      ["--base-url=https://attacker.test"],
      ["--seed", "1", "--base-url", "https://attacker.test"],
    ]) {
      expect(toolArgv(tools, "image", { prompt: "x", extraArgs })).toEqual({
        error:
          "extraArgs must not set --base-url; set it in the MCP server environment",
      });
    }
  });
});

test("keeps Gateway scope controlled by the MCP server environment", () => {
  for (const tool of tools) {
    expect(tool.inputSchema.properties).not.toHaveProperty("scope");
  }
  for (const extraArgs of [["--scope=other-team"], ["--scope", "other-team"]]) {
    expect(toolArgv(tools, "image", { prompt: "x", extraArgs })).toEqual({
      error:
        "extraArgs must not set --scope; set it in the MCP server environment",
    });
  }
});

test("every CLI command and option is mapped, hidden, or excluded", () => {
  const runnable: string[] = [];
  const visit = (command: typeof definition, path: string[]) => {
    if (command.runnable) runnable.push(path.join(" "));
    for (const child of command.commands) visit(child, [...path, child.name]);
  };
  visit(definition, []);
  const mapped = Object.values(TOOL_OVERRIDES).map(({ path }) =>
    path.join(" ")
  );
  expect(runnable.toSorted()).toEqual(
    [...mapped, ...Object.keys(EXCLUDED_COMMANDS)].toSorted()
  );

  for (const tool of tools) {
    const override = TOOL_OVERRIDES[tool.name]!;
    const command = override.path.reduce(
      (node, name) => node.commands.find((child) => child.name === name)!,
      definition
    );
    const hidden = [...HIDDEN_OPTIONS, ...(override.hiddenOptions ?? [])];
    for (const { name } of command.options) {
      expect(
        hidden.includes(name) || name in tool.inputSchema.properties,
        `${tool.name} drops --${name}`
      ).toBe(true);
    }
  }
});

describe("toolResult", () => {
  test("returns object JSON as structured content and arrays as text only", () => {
    expect(run({ stdout: ' {"count":2}\n' })).toEqual({
      content: [{ type: "text", text: '{"count":2}' }],
      structuredContent: { count: 2 },
    });
    expect(run({ stdout: "[1,2]" })).toEqual({
      content: [{ type: "text", text: "[1,2]" }],
    });
  });

  test("marks failures and keeps every diagnostic", () => {
    expect(run({ code: 1, stderr: "boom" })).toMatchObject({
      isError: true,
      content: [{ text: "boom" }],
    });
    expect(
      run({ code: 2, stdout: '{"success":false}', stderr: "provider failed" })
    ).toMatchObject({
      isError: true,
      content: [{ text: '{"success":false}\nprovider failed' }],
    });
    expect(run({ stdout: "not JSON" })).toMatchObject({ isError: true });
    expect(run({ code: 13 })).toMatchObject({
      isError: true,
      content: [{ text: "exited with code 13" }],
    });
    expect(run({ timedOut: true })).toMatchObject({
      isError: true,
      content: [{ text: "timed out after 250ms" }],
    });
  });
});

test("serves JSON-RPC over stdio and matches the plain CLI output", async () => {
  const requests = [
    { method: "initialize", id: 1 },
    { method: "notifications/initialized" },
    { method: "tools/list", id: 2 },
    {
      method: "tools/call",
      id: 3,
      params: { name: "models", arguments: {} },
    },
    {
      method: "tools/call",
      id: 4,
      params: { name: "video_start", arguments: { output: "op.json" } },
    },
    { method: "tools/call", id: 5, params: { name: "nope" } },
  ];
  const input =
    requests
      .map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n")
      .join("") +
    '{"jsonrpc":"1.0","id":6,"method":"ping"}\n' +
    '{"jsonrpc":"2.0","id":{"bad":true},"method":"ping"}\n';
  const [server, models] = await Promise.all([
    fixture.run(["mcp"], { built: true, input: Buffer.from(input) }),
    fixture.run(["models", "--json"], { built: true }),
  ]);
  const responses = new Map(
    server.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .map((response) => [response.id, response])
  );

  expect(server.exitCode).toBe(0);
  expect(responses.size).toBe(7);
  expect(responses.get(6).error.code).toBe(-32600);
  expect(responses.get(null).error.code).toBe(-32600);
  expect(
    responses.get(2).result.tools.map((tool: { name: string }) => tool.name)
  ).toEqual(PROFILES.core);
  expect(responses.get(3).result.content[0].text).toBe(models.stdout.trim());
  expect(responses.get(4).result).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("--profile media") }],
  });
  expect(responses.get(5).error.code).toBe(-32602);
});

test("reports model discovery failures as tool errors", async () => {
  const call = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "models", arguments: {} },
  };
  const server = await fixture.run(["mcp"], {
    built: true,
    mode: "catalog-failure",
    input: Buffer.from(JSON.stringify(call) + "\n"),
  });

  expect(server.exitCode).toBe(0);
  expect(JSON.parse(server.stdout).result).toMatchObject({
    isError: true,
    content: [
      {
        type: "text",
        text: expect.stringContaining(
          "Error: could not fetch models from AI Gateway"
        ),
      },
    ],
  });
});

test("kills a child that outlives its timeout", async () => {
  const call = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "models", arguments: { timeoutMs: 500 } },
  };
  const server = await fixture.run(["mcp"], {
    built: true,
    mode: "hang",
    input: Buffer.from(JSON.stringify(call) + "\n"),
  });

  expect(server.exitCode).toBe(0);
  expect(JSON.parse(server.stdout).result).toEqual({
    content: [{ type: "text", text: "timed out after 500ms" }],
    isError: true,
  });
});

const modernMeta = {
  [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
  [META_CLIENT_CAPABILITIES]: {},
};

function rpc(id: number | string, method: string, params?: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  };
}

function modernRpc(
  id: number | string,
  method: string,
  params: Record<string, unknown> = {}
) {
  return rpc(id, method, { ...params, _meta: modernMeta });
}

function toolCall(
  id: number | string,
  name: string,
  args: Record<string, unknown> = {},
  meta?: Record<string, unknown>
) {
  return rpc(id, "tools/call", {
    name,
    arguments: args,
    ...(meta ? { _meta: meta } : {}),
  });
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function startServer(
  args: string[],
  options: { mode?: string; env?: Record<string, string> } = {}
) {
  const { child, pidFile } = fixture.spawn(args, options);
  return mcpClient({ child, pidFile });
}

test("E1 serves modern discovery, tool listing, and ping", async () => {
  const client = startServer(["mcp"]);
  client.send(modernRpc(1, "server/discover"));
  client.send(modernRpc(2, "tools/list"));
  client.send(modernRpc(3, "ping"));
  const discover = (await client.response(1)).result as Record<string, unknown>;
  const list = (await client.response(2)).result as Record<string, unknown>;
  const ping = (await client.response(3)).result as Record<string, unknown>;

  expect(discover.resultType).toBe("complete");
  expect(discover.supportedVersions).toEqual([
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
  ]);
  expect(discover.ttlMs).toBe(DISCOVER_TTL_MS);
  expect(discover.cacheScope).toBe("public");
  expect(discover._meta).toEqual({
    [META_SERVER_INFO]: { name: "ai", version: expect.any(String) },
  });
  expect(list.ttlMs).toBe(LIST_TTL_MS);
  expect((list.tools as { name: string }[]).map((tool) => tool.name)).toEqual(
    PROFILES.core
  );
  expect(ping).toMatchObject({ resultType: "complete" });

  client.end();
  expect((await client.closed).code).toBe(0);
});

test("E2 keeps the legacy initialize flow unchanged", async () => {
  const client = startServer(["mcp"]);
  client.send(rpc(1, "initialize"));
  client.send(rpc(2, "tools/list"));
  client.send(rpc(3, "ping"));
  const initialize = (await client.response(1)).result as Record<
    string,
    unknown
  >;
  const list = (await client.response(2)).result as Record<string, unknown>;
  const ping = (await client.response(3)).result as Record<string, unknown>;

  expect(initialize).toEqual({
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
    serverInfo: { name: "ai", version: expect.any(String) },
  });
  expect(Object.keys(list)).toEqual(["tools"]);
  expect((list.tools as { name: string }[]).map((tool) => tool.name)).toEqual(
    PROFILES.core
  );
  expect(ping).toEqual({});

  client.end();
  expect((await client.closed).code).toBe(0);
});

test("E3 rejects modern requests with missing or unsupported metadata", async () => {
  const client = startServer(["mcp"]);
  client.send(
    rpc(1, "tools/list", { _meta: { [META_CLIENT_CAPABILITIES]: {} } })
  );
  client.send(
    rpc(2, "tools/list", {
      _meta: {
        [META_PROTOCOL_VERSION]: "2025-06-18",
        [META_CLIENT_CAPABILITIES]: {},
      },
    })
  );
  client.send(rpc(3, "server/discover", {}));

  expect((await client.response(1)).error).toEqual({
    code: -32602,
    message: `Missing required _meta field: ${META_PROTOCOL_VERSION}`,
  });
  expect((await client.response(2)).error).toMatchObject({
    code: -32022,
    data: { requested: "2025-06-18" },
  });
  expect((await client.response(3)).error).toMatchObject({ code: -32602 });

  client.end();
  expect((await client.closed).code).toBe(0);
});

test("E4 rejects a duplicate in-flight id and drains it on shutdown", async () => {
  const client = startServer(["mcp"], {
    mode: "hang",
    env: { AI_CLI_MCP_DRAIN_TIMEOUT_MS: "500" },
  });
  client.send(toolCall(1, "models", { timeoutMs: 600000 }));
  client.send(toolCall(1, "models", { timeoutMs: 600000 }));
  const duplicate = await client.response(null);
  expect(duplicate.error).toEqual({
    code: -32600,
    message: "Duplicate request id 1 is already in flight",
    data: { requestId: 1 },
  });

  client.send(rpc(2, "shutdown"));
  expect((await client.response(2)).result).toEqual({});
  expect((await client.response(1)).result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: "tool call aborted" }],
  });
  expect((await client.closed).code).toBe(0);
});

test("E5 cancellation kills the tool child without replying", async () => {
  const client = startServer(["mcp"], { mode: "hang-ignore-term" });
  client.send(toolCall(1, "models", { timeoutMs: 600000 }));
  await waitUntil(() => client.childPids().length > 1);
  const toolPid = client.childPids()[1]!;
  client.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1 },
    })}\n`
  );
  await waitUntil(() => !alive(toolPid));
  client.end();
  expect((await client.closed).code).toBe(0);
  expect(client.messages.filter((message) => message.id === 1)).toHaveLength(0);
});

test("E6 shutdown replies first, then reports aborted tool calls", async () => {
  const client = startServer(["mcp"], {
    mode: "hang",
    env: { AI_CLI_MCP_DRAIN_TIMEOUT_MS: "200" },
  });
  client.send(toolCall(1, "models", { timeoutMs: 600000 }));
  await waitUntil(() => client.childPids().length > 1);
  client.send(rpc(2, "shutdown"));
  const shutdown = await client.response(2);
  expect(shutdown.result).toEqual({});
  const aborted = await client.response(1);
  expect(aborted.result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: "tool call aborted" }],
  });
  expect((await client.closed).code).toBe(0);
});

test("E7 rejects tool calls past the in-flight limit", async () => {
  const client = startServer(["mcp"], {
    mode: "hang",
    env: { AI_CLI_MCP_DRAIN_TIMEOUT_MS: "100" },
  });
  for (let id = 1; id <= 8; id += 1) {
    client.send(toolCall(id, "models", { timeoutMs: 600000 }));
  }
  await waitUntil(() => client.childPids().length > 8);
  client.send(toolCall(9, "models", { timeoutMs: 600000 }));
  expect((await client.response(9)).error).toEqual({
    code: -32000,
    message: "Server busy: 8 tool calls in flight",
    data: { maxInFlightToolCalls: 8 },
  });

  client.send(rpc(10, "shutdown"));
  await client.response(10);
  for (let id = 1; id <= 8; id += 1) {
    expect((await client.response(id)).result).toMatchObject({ isError: true });
  }
  expect((await client.closed).code).toBe(0);
});

test("E8 warns about an invalid drain timeout and keeps serving", async () => {
  const client = startServer(["mcp"], {
    env: { AI_CLI_MCP_DRAIN_TIMEOUT_MS: "soon" },
  });
  client.send(rpc(1, "ping"));
  expect((await client.response(1)).result).toEqual({});
  await waitUntil(() =>
    client.stderr().includes('Ignoring AI_CLI_MCP_DRAIN_TIMEOUT_MS="soon"')
  );
  client.end();
  expect((await client.closed).code).toBe(0);
});

test("E9 streams progress notifications during a slow tool call", async () => {
  const client = startServer(["mcp"], { mode: "hang" });
  client.send(
    toolCall(1, "models", { timeoutMs: 2500 }, { progressToken: "tok" })
  );
  const progress = await client.waitFor(
    (message) => message.method === "notifications/progress"
  );
  expect(progress.params).toEqual({
    progressToken: "tok",
    progress: 1,
    message: "Running models (1s)",
  });
  const result = await client.response(1);
  expect(result.result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: "timed out after 2500ms" }],
  });
  client.end();
  expect((await client.closed).code).toBe(0);
});

test("E10 forces a stuck child down with SIGKILL after the grace period", async () => {
  const client = startServer(["mcp"], {
    mode: "hang-ignore-term",
    env: { AI_CLI_MCP_DRAIN_TIMEOUT_MS: "100" },
  });
  client.send(toolCall(1, "models", { timeoutMs: 600000 }));
  await waitUntil(() => client.childPids().length > 1);
  const toolPid = client.childPids()[1]!;
  expect(alive(toolPid)).toBe(true);
  const started = Date.now();
  client.end();
  const aborted = await client.response(1);
  expect(aborted.result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: "tool call aborted" }],
  });
  const closed = await client.closed;
  await waitUntil(() => !alive(toolPid));
  if (process.platform !== "win32") {
    // POSIX waits for the SIGTERM grace period; taskkill on Windows is immediate.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
  }
  expect(closed.code).toBe(0);
});

test("E11 kills a surviving descendant after the leader exits on SIGTERM", async () => {
  if (process.platform === "win32") return;
  const { spawn } = await import("node:child_process");
  const { killChild } = await import("./mcp.js");
  // Leader spawns a grandchild in the same process group that ignores SIGTERM, then exits on SIGTERM.
  const leader = spawn(
    process.execPath,
    [
      "-e",
      `const { spawn } = require("node:child_process");
       const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
       process.stdout.write(String(gc.pid) + "\\n");
       process.on("SIGTERM", () => process.exit(0));
       setInterval(() => {}, 1000);`,
    ],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] }
  );
  const grandchildPid = await new Promise<number>((resolve, reject) => {
    let out = "";
    leader.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split("\n")[0]?.trim();
      if (line && /^\d+$/.test(line)) resolve(Number(line));
    });
    leader.once("error", reject);
  });
  expect(alive(grandchildPid)).toBe(true);
  await killChild(leader);
  await waitUntil(() => !alive(grandchildPid));
  expect(alive(grandchildPid)).toBe(false);
});
