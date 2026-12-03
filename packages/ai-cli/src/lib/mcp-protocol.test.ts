import { expect, test } from "vitest";

import {
  DEFAULT_LEGACY_PROTOCOL_VERSION,
  DISCOVER_TTL_MS,
  INVALID_PARAMS,
  INVALID_REQUEST,
  LEGACY_PROTOCOL_VERSIONS,
  LIST_TTL_MS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  MODERN_PROTOCOL_VERSION,
  ProtocolError,
  SUPPORTED_PROTOCOL_VERSIONS,
  type SessionState,
  UNSUPPORTED_PROTOCOL_VERSION,
  discoverResult,
  idKey,
  markInitialized,
  negotiateInitialize,
  resolveRequestContext,
  serverInfo,
  wrapResult,
} from "./mcp-protocol.js";

const modernMeta = {
  [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
  [META_CLIENT_CAPABILITIES]: { roots: {} },
};

function newSession(): SessionState {
  return { modernSeen: false };
}

function capture(fn: () => unknown): ProtocolError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProtocolError) return error;
    throw error;
  }
  throw new Error("expected a ProtocolError");
}

test("P1 idKey keeps numeric and string ids apart, including falsy ids", () => {
  expect(idKey(1)).toBe("number:1");
  expect(idKey("1")).toBe("string:1");
  expect(idKey(1)).not.toBe(idKey("1"));
  expect(idKey(0)).toBe("number:0");
  expect(idKey("")).toBe("string:");
  const keys = [0, "", 1, "1", -1].map((id) => idKey(id));
  expect(new Set(keys).size).toBe(keys.length);
});

test("P2 protocol constants match the published contract", () => {
  expect(MODERN_PROTOCOL_VERSION).toBe("2026-07-28");
  expect(LEGACY_PROTOCOL_VERSIONS).toEqual([
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
  ]);
  expect(DEFAULT_LEGACY_PROTOCOL_VERSION).toBe("2025-11-25");
  expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual([
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
  ]);
  expect(META_PROTOCOL_VERSION).toBe("io.modelcontextprotocol/protocolVersion");
  expect(META_CLIENT_CAPABILITIES).toBe(
    "io.modelcontextprotocol/clientCapabilities"
  );
  expect(META_SERVER_INFO).toBe("io.modelcontextprotocol/serverInfo");
  expect(DISCOVER_TTL_MS).toBe(3_600_000);
  expect(LIST_TTL_MS).toBe(300_000);
});

test("P3 rejects params that are not an object", () => {
  for (const params of [[], "text", 3, true, null]) {
    const error = capture(() =>
      resolveRequestContext(newSession(), "tools/list", params)
    );
    expect(error.code).toBe(INVALID_PARAMS);
    expect(error.message).toBe("params must be an object");
  }
  expect(resolveRequestContext(newSession(), "tools/list", undefined).era).toBe(
    "legacy"
  );
});

test("P4 initialize always takes the legacy path, even with modern metadata", () => {
  const session = newSession();
  const ctx = resolveRequestContext(session, "initialize", {
    ...modernMeta,
    protocolVersion: "2025-06-18",
  });
  expect(ctx).toEqual({
    era: "legacy",
    protocolVersion: DEFAULT_LEGACY_PROTOCOL_VERSION,
    clientCapabilities: {},
    progressToken: undefined,
    implicit: true,
  });
  expect(session.modernSeen).toBe(false);
});

test("P5 metadata-free requests before initialize are implicit legacy", () => {
  const session = newSession();
  const ctx = resolveRequestContext(session, "tools/list", {
    _meta: { [META_SERVER_INFO]: { name: "other", version: "1" } },
  });
  expect(ctx).toEqual({
    era: "legacy",
    protocolVersion: "2025-11-25",
    clientCapabilities: {},
    progressToken: undefined,
    implicit: true,
  });
  expect(session.modernSeen).toBe(false);
});

test("P6 metadata-free ping stays legacy and keeps a valid progress token", () => {
  const context = resolveRequestContext(newSession(), "ping", {
    _meta: { progressToken: 7 },
  });
  expect(context).toMatchObject({
    era: "legacy",
    protocolVersion: "2025-11-25",
    implicit: true,
    progressToken: 7,
  });
  for (const progressToken of [1.5, true, null, {}, [1]]) {
    expect(
      resolveRequestContext(newSession(), "ping", {
        _meta: { progressToken },
      }).progressToken
    ).toBeUndefined();
  }
  expect(
    resolveRequestContext(newSession(), "ping", { _meta: { progressToken: 0 } })
      .progressToken
  ).toBe(0);
});

test("P7 modern discovery without a protocol version is an invalid-params error", () => {
  const session = newSession();
  const missing = capture(() =>
    resolveRequestContext(session, "server/discover", {})
  );
  expect(missing.code).toBe(INVALID_PARAMS);
  expect(missing.message).toBe(
    `Missing required _meta field: ${META_PROTOCOL_VERSION}`
  );
  const partial = capture(() =>
    resolveRequestContext(session, "tools/list", {
      _meta: { [META_CLIENT_CAPABILITIES]: {} },
    })
  );
  expect(partial.code).toBe(INVALID_PARAMS);
  expect(partial.message).toBe(
    `Missing required _meta field: ${META_PROTOCOL_VERSION}`
  );
  expect(session.modernSeen).toBe(false);
});

test("P8 a legacy version in _meta is an unsupported-version error", () => {
  for (const requested of [...LEGACY_PROTOCOL_VERSIONS, "2027-01-01"]) {
    const error = capture(() =>
      resolveRequestContext(newSession(), "tools/list", {
        _meta: {
          [META_PROTOCOL_VERSION]: requested,
          [META_CLIENT_CAPABILITIES]: {},
        },
      })
    );
    expect(error.code).toBe(UNSUPPORTED_PROTOCOL_VERSION);
    expect(error.data).toEqual({
      supported: [...SUPPORTED_PROTOCOL_VERSIONS],
      requested,
    });
  }
});

test("P9 modern requests must declare client capabilities", () => {
  for (const clientCapabilities of [undefined, "none", [], null]) {
    const error = capture(() =>
      resolveRequestContext(newSession(), "server/discover", {
        _meta: {
          [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
          [META_CLIENT_CAPABILITIES]: clientCapabilities,
        },
      })
    );
    expect(error.code).toBe(INVALID_PARAMS);
    expect(error.message).toBe(
      `Missing required _meta field: ${META_CLIENT_CAPABILITIES}`
    );
  }
});

test("P10 modern requests resolve the modern era and mark the session", () => {
  const session = newSession();
  const ctx = resolveRequestContext(session, "tools/list", {
    _meta: {
      ...modernMeta,
      progressToken: "p-1",
    },
  });
  expect(ctx).toEqual({
    era: "modern",
    protocolVersion: MODERN_PROTOCOL_VERSION,
    clientCapabilities: { roots: {} },
    progressToken: "p-1",
    implicit: false,
  });
  expect(session.modernSeen).toBe(true);
});

test("P11 after a modern request, metadata-free requests must initialize first", () => {
  const session = newSession();
  resolveRequestContext(session, "server/discover", { _meta: modernMeta });
  const error = capture(() =>
    resolveRequestContext(session, "tools/list", undefined)
  );
  expect(error.code).toBe(INVALID_PARAMS);
  expect(error.message).toBe(
    `Missing required _meta field: ${META_PROTOCOL_VERSION}; send initialize first to use a legacy protocol version`
  );
  expect(error.data).toEqual({
    supported: [...SUPPORTED_PROTOCOL_VERSIONS],
  });
  expect(resolveRequestContext(session, "ping", undefined).implicit).toBe(true);
});

test("P12 a negotiated legacy session serves metadata-free requests", () => {
  const session = newSession();
  negotiateInitialize(session, {
    protocolVersion: "2025-06-18",
    capabilities: { roots: { listChanged: true } },
  });
  const ctx = resolveRequestContext(session, "tools/list", undefined);
  expect(ctx).toEqual({
    era: "legacy",
    protocolVersion: "2025-06-18",
    clientCapabilities: { roots: { listChanged: true } },
    progressToken: undefined,
    implicit: false,
  });
});

test("P13 initialize echoes known versions, defaults unknown ones, and runs once", () => {
  const session = newSession();
  const first = negotiateInitialize(session, {
    protocolVersion: "2024-11-05",
    capabilities: { roots: {} },
  });
  expect(first).toEqual({
    protocolVersion: "2024-11-05",
    capabilities: { tools: {} },
    serverInfo: serverInfo(),
  });
  const duplicate = capture(() => negotiateInitialize(session, {}));
  expect(duplicate.code).toBe(INVALID_REQUEST);
  expect(duplicate.message).toBe("initialize already completed");

  const lenient = newSession();
  expect(negotiateInitialize(lenient).protocolVersion).toBe("2025-11-25");
  expect(lenient.legacy).toEqual({
    protocolVersion: "2025-11-25",
    clientCapabilities: {},
    initialized: false,
  });
  const unknown = newSession();
  expect(
    negotiateInitialize(unknown, {
      protocolVersion: "1999-01-01",
      capabilities: "not-an-object",
    }).protocolVersion
  ).toBe(DEFAULT_LEGACY_PROTOCOL_VERSION);
  expect(unknown.legacy?.clientCapabilities).toEqual({});
  markInitialized(unknown);
  expect(unknown.legacy?.initialized).toBe(true);
});

test("P14 wrapResult only decorates modern object results", () => {
  const legacy = resolveRequestContext(newSession(), "ping", undefined);
  const result = { tools: [] };
  expect(wrapResult(legacy, result)).toBe(result);
  expect(wrapResult(legacy, "text")).toBe("text");

  const modern = resolveRequestContext(newSession(), "server/discover", {
    _meta: modernMeta,
  });
  expect(wrapResult(modern, null)).toBeNull();
  expect(wrapResult(modern, "text")).toBe("text");
  expect(wrapResult(modern, { tools: [] })).toEqual({
    tools: [],
    resultType: "complete",
    _meta: { [META_SERVER_INFO]: serverInfo() },
  });
  expect(
    wrapResult(modern, { resultType: "input_required", _meta: { extra: 1 } })
  ).toEqual({
    resultType: "input_required",
    _meta: { extra: 1, [META_SERVER_INFO]: serverInfo() },
  });
  const claimed = { name: "custom", version: "9" };
  expect(
    wrapResult(modern, { _meta: { [META_SERVER_INFO]: claimed } })
  ).toEqual({
    resultType: "complete",
    _meta: { [META_SERVER_INFO]: claimed },
  });
});

test("P15 discoverResult advertises versions, capabilities, and cache hints", () => {
  expect(discoverResult({ tools: {} })).toEqual({
    resultType: "complete",
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: { tools: {} },
    ttlMs: DISCOVER_TTL_MS,
    cacheScope: "public",
    _meta: { [META_SERVER_INFO]: serverInfo() },
  });
  expect(discoverResult({}, "Use ai tools").instructions).toBe("Use ai tools");
  expect("instructions" in discoverResult({})).toBe(false);
});

test("P16 server/discover requires modern metadata but tolerates extra fields", () => {
  const session = newSession();
  const error = capture(() =>
    resolveRequestContext(session, "server/discover", { _meta: {} })
  );
  expect(error.code).toBe(INVALID_PARAMS);

  const ctx = resolveRequestContext(session, "server/discover", {
    _meta: { ...modernMeta, traceId: "t-1" },
    cursor: "ignored",
  });
  expect(ctx.era).toBe("modern");
  expect(ctx.clientCapabilities).toEqual({ roots: {} });
  expect(session.modernSeen).toBe(true);
});
