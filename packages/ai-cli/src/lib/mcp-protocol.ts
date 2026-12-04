import pkg from "../../package.json";

/** Protocol version where requests carry their version in `params._meta`. */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/** Initialize-based protocol versions this server still serves. */
export const LEGACY_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

/** Version returned when a legacy client asks for one we do not know. */
export const DEFAULT_LEGACY_PROTOCOL_VERSION = "2025-11-25";

export const SUPPORTED_PROTOCOL_VERSIONS = [
  MODERN_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
] as const;

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_CAPABILITIES =
  "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** How long a client may cache `server/discover`. */
export const DISCOVER_TTL_MS = 3_600_000;
/** How long a client may cache `tools/list`. */
export const LIST_TTL_MS = 300_000;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const SERVER_BUSY = -32000;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

export type ProtocolErrorData = Record<string, unknown>;

/** A JSON-RPC error with a protocol-level code and optional `data`. */
export class ProtocolError extends Error {
  readonly code: number;
  readonly data: ProtocolErrorData | undefined;

  constructor(code: number, message: string, data?: ProtocolErrorData) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.data = data;
  }
}

/** Negotiated legacy session state. */
export interface LegacySession {
  protocolVersion: string;
  clientCapabilities: Record<string, unknown>;
  initialized: boolean;
}

/** Per-connection protocol state. */
export interface SessionState {
  legacy?: LegacySession;
  modernSeen: boolean;
}

/** Where a request came from and which rules apply to its result. */
export interface RequestContext {
  era: "legacy" | "modern";
  protocolVersion: string;
  clientCapabilities: Record<string, unknown>;
  progressToken?: string | number;
  implicit: boolean;
}

export interface InitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo: { name: string; version: string };
}

export interface DiscoverResult {
  resultType: "complete";
  supportedVersions: string[];
  capabilities: Record<string, unknown>;
  instructions?: string;
  ttlMs: number;
  cacheScope: "public";
  _meta: Record<string, unknown>;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Distinguishes `1` from `"1"` and keeps `0` and `""` usable as ids. */
export function idKey(id: string | number): string {
  return `${typeof id}:${id}`;
}

export function isValidRequestId(id: unknown): id is string | number {
  return (
    typeof id === "string" ||
    (typeof id === "number" && Number.isSafeInteger(id))
  );
}

export function serverInfo(): { name: string; version: string } {
  return { name: "ai", version: pkg.version };
}

function legacyContext(
  session: SessionState,
  progressToken: string | number | undefined
): RequestContext {
  if (session.legacy) {
    return {
      era: "legacy",
      protocolVersion: session.legacy.protocolVersion,
      clientCapabilities: session.legacy.clientCapabilities,
      progressToken,
      implicit: false,
    };
  }
  return {
    era: "legacy",
    protocolVersion: DEFAULT_LEGACY_PROTOCOL_VERSION,
    clientCapabilities: {},
    progressToken,
    implicit: true,
  };
}

/**
 * Decide whether a request is legacy or modern, or throw a `ProtocolError`.
 * The order matters: `initialize` always negotiates the legacy handshake, and
 * metadata-free requests stay legacy until a modern request has been seen.
 */
export function resolveRequestContext(
  session: SessionState,
  method: string,
  params: unknown
): RequestContext {
  if (params !== undefined && !isObject(params)) {
    throw new ProtocolError(INVALID_PARAMS, "params must be an object");
  }
  const meta =
    isObject(params) && isObject(params._meta) ? params._meta : undefined;
  const token = meta?.progressToken;
  const progressToken =
    typeof token === "string" ||
    (typeof token === "number" && Number.isSafeInteger(token))
      ? token
      : undefined;

  if (method === "initialize") return legacyContext(session, progressToken);

  const modern =
    method === "server/discover" ||
    (meta !== undefined &&
      (Object.hasOwn(meta, META_PROTOCOL_VERSION) ||
        Object.hasOwn(meta, META_CLIENT_CAPABILITIES)));

  if (modern) {
    const version = meta?.[META_PROTOCOL_VERSION];
    if (typeof version !== "string") {
      throw new ProtocolError(
        INVALID_PARAMS,
        `Missing required _meta field: ${META_PROTOCOL_VERSION}`
      );
    }
    if (version !== MODERN_PROTOCOL_VERSION) {
      throw new ProtocolError(
        UNSUPPORTED_PROTOCOL_VERSION,
        `Unsupported protocol version: ${version}`,
        { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: version }
      );
    }
    const clientCapabilities = meta?.[META_CLIENT_CAPABILITIES];
    if (!isObject(clientCapabilities)) {
      throw new ProtocolError(
        INVALID_PARAMS,
        `Missing required _meta field: ${META_CLIENT_CAPABILITIES}`
      );
    }
    session.modernSeen = true;
    return {
      era: "modern",
      protocolVersion: MODERN_PROTOCOL_VERSION,
      clientCapabilities,
      progressToken,
      implicit: false,
    };
  }

  if (session.legacy) return legacyContext(session, progressToken);
  if (method === "ping") {
    return {
      era: "legacy",
      protocolVersion: DEFAULT_LEGACY_PROTOCOL_VERSION,
      clientCapabilities: {},
      progressToken,
      implicit: true,
    };
  }
  if (session.modernSeen) {
    throw new ProtocolError(
      INVALID_PARAMS,
      `Missing required _meta field: ${META_PROTOCOL_VERSION}; send initialize first to use a legacy protocol version`,
      { supported: [...SUPPORTED_PROTOCOL_VERSIONS] }
    );
  }
  return {
    era: "legacy",
    protocolVersion: DEFAULT_LEGACY_PROTOCOL_VERSION,
    clientCapabilities: {},
    progressToken,
    implicit: true,
  };
}

/** Record the legacy handshake and answer with the negotiated version. */
export function negotiateInitialize(
  session: SessionState,
  params?: Record<string, unknown>
): InitializeResult {
  if (session.legacy) {
    throw new ProtocolError(INVALID_REQUEST, "initialize already completed");
  }
  const requested = params?.protocolVersion;
  const protocolVersion =
    typeof requested === "string" &&
    (LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : DEFAULT_LEGACY_PROTOCOL_VERSION;
  session.legacy = {
    protocolVersion,
    clientCapabilities: isObject(params?.capabilities)
      ? params.capabilities
      : {},
    initialized: false,
  };
  return {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: serverInfo(),
  };
}

export function markInitialized(session: SessionState): void {
  if (session.legacy) session.legacy.initialized = true;
}

/**
 * Modern results declare their completion state and server identity. Legacy
 * results and non-object results pass through untouched.
 */
export function wrapResult(ctx: RequestContext, result: unknown): unknown {
  if (ctx.era === "legacy" || !isObject(result)) return result;
  const meta = isObject(result._meta) ? result._meta : {};
  return {
    ...result,
    resultType: result.resultType ?? "complete",
    _meta: {
      ...meta,
      [META_SERVER_INFO]: meta[META_SERVER_INFO] ?? serverInfo(),
    },
  };
}

export function discoverResult(
  capabilities: Record<string, unknown>,
  instructions?: string
): DiscoverResult {
  return {
    resultType: "complete",
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities,
    ...(instructions === undefined ? {} : { instructions }),
    ttlMs: DISCOVER_TTL_MS,
    cacheScope: "public",
    _meta: { [META_SERVER_INFO]: serverInfo() },
  };
}
