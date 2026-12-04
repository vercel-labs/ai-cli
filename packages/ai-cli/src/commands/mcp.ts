import { spawn, type ChildProcess } from "node:child_process";

import type { Command, CommandDefinition } from "../lib/command.js";
import {
  createMcpServer,
  DEFAULT_DRAIN_TIMEOUT_MS,
  KILL_GRACE_MS,
  type ToolCallContext,
} from "../lib/mcp-transport.js";

export { KILL_GRACE_MS };

type Profile = "core" | "media" | "all";

interface Input {
  type: "string" | "array" | "boolean" | "integer";
  description: string;
  flag?: string;
  falseFlag?: string;
  items?: Record<string, unknown>;
  enum?: string[];
  minItems?: number;
  minimum?: number;
  maximum?: number;
  default?: number;
}

interface Question {
  id: string;
  type: "boolean" | "choice" | "score";
  question: string;
  choices?: string[];
  levels?: string[];
}

interface Run {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  timeoutMs: number;
}

interface CallToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const WRITES = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
const READS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
const STRING_ITEMS = { type: "string" };
const QUESTION_CRITERIA: Partial<
  Record<Question["type"], "choices" | "levels">
> = { choice: "choices", score: "levels" };
const QUESTION_REQUIRED = ["id", "type", "question"];
const QUESTION_INPUTS: Record<string, Input> = {
  id: { type: "string", description: "Question ID, without =" },
  type: {
    type: "string",
    enum: ["boolean", "choice", "score"],
    description: "Answer type",
  },
  question: { type: "string", description: "Question to ask" },
  choices: {
    type: "array",
    items: STRING_ITEMS,
    description: "Choice labels without commas; required for choice questions",
  },
  levels: {
    type: "array",
    items: STRING_ITEMS,
    description:
      "Score levels without commas, lowest to highest; required for score questions",
  },
};
const SHARED_INPUTS: Record<string, Input> = {
  cwd: { type: "string", description: "Working directory for the run" },
  extraArgs: {
    type: "array",
    items: STRING_ITEMS,
    description: "Extra CLI flags appended last",
  },
  timeoutMs: {
    type: "integer",
    minimum: 1,
    maximum: 2147483647,
    default: 600000,
    description: "Child process timeout in milliseconds",
  },
};
const DECIDE_INPUTS: Record<string, Input> = {
  questions: {
    type: "array",
    minItems: 1,
    items: {
      type: "object",
      properties: QUESTION_INPUTS,
      required: QUESTION_REQUIRED,
      additionalProperties: false,
    },
    description:
      "Named boolean, choice, or score questions; choices and levels must not contain commas",
  },
  state: {
    type: "string",
    description: "Text or JSON state written to stdin",
  },
};

interface ToolOverride {
  path: string[];
  profile: Exclude<Profile, "all">;
  json: boolean;
  annotations: typeof WRITES;
  hint: string;
  required?: string[];
  inputs?: Record<string, Input>;
  hiddenOptions?: string[];
}

/** Command mappings and agent hints that the CLI definitions cannot supply. */
export const TOOL_OVERRIDES: Record<string, ToolOverride> = {
  text: {
    path: ["text"],
    profile: "core",
    json: true,
    annotations: WRITES,
    hint: "Returns JSON metadata with a saved file path to read; without output the file is written to cwd (or AI_CLI_OUTPUT_DIR). Useful extraArgs: --format, --max-tokens.",
  },
  image: {
    path: ["image"],
    profile: "core",
    json: true,
    annotations: WRITES,
    hint: "Returns a JSON manifest with saved file paths; without output files are written to cwd (or AI_CLI_OUTPUT_DIR). Pass a returned file path to the decide tool's images. Useful extraArgs: --seed, --mask.",
  },
  decide: {
    path: ["decide"],
    profile: "core",
    json: false,
    annotations: READS,
    hint: "Supply state, images, or both. Useful extraArgs: --input, --max-retries.",
    required: ["questions"],
    inputs: DECIDE_INPUTS,
    hiddenOptions: [
      "boolean",
      "choice",
      "choices",
      "score",
      "levels",
      "questions",
    ],
  },
  models: {
    path: ["models"],
    profile: "core",
    json: true,
    annotations: READS,
    hint: "Discover model IDs before generating; pass model for one model's details.",
  },
  video_start: {
    path: ["video", "start"],
    profile: "media",
    json: false,
    annotations: WRITES,
    hint: "Set output and pass that file path to the video_status tool. Useful extraArgs: --seed, --resolution.",
    required: ["output"],
  },
  video_status: {
    path: ["video", "status"],
    profile: "media",
    json: false,
    annotations: { ...WRITES, idempotentHint: true },
    hint: "Set download to save completed videos. Useful extraArgs: --download-max-bytes, --max-retries.",
  },
  audio_speak: {
    path: ["audio", "speak"],
    profile: "media",
    json: true,
    annotations: WRITES,
    hint: "Returns JSON metadata with saved file paths; without output files are written to cwd (or AI_CLI_OUTPUT_DIR). Useful extraArgs: --format, --speed.",
    required: ["text"],
  },
  audio_transcribe: {
    path: ["audio", "transcribe"],
    profile: "media",
    json: true,
    annotations: WRITES,
    hint: "Returns JSON metadata with a saved file path to read; without output the file is written to cwd (or AI_CLI_OUTPUT_DIR). Useful extraArgs: --format, --count.",
    required: ["audio"],
  },
};

/** Commands deliberately omitted from MCP discovery. */
export const EXCLUDED_COMMANDS: Record<string, string> = {
  video: "Blocking poll; use video start and video status instead.",
  mcp: "This server is not a tool.",
  login: "Credentials stay with the person.",
  logout: "Credentials stay with the person.",
};

/** Gateway connection options; only the server environment may set them, so an agent cannot send the Gateway key elsewhere. */
export const CONNECTION_OPTIONS = [
  "headers",
  "baseUrl",
  "teamIdOrSlug",
  "scope",
];

/** Options never exposed as typed inputs. */
export const HIDDEN_OPTIONS = [
  "json",
  "quiet",
  "preview",
  "play",
  "waveform",
  ...CONNECTION_OPTIONS,
];

/** Generate MCP schemas and argument bindings from the registered CLI tree. */
export function buildTools(definition: CommandDefinition) {
  return Object.entries(TOOL_OVERRIDES).map(([name, override]) => {
    let command = definition;
    for (const part of override.path) {
      const child = command.commands.find(
        (candidate) => candidate.name === part
      );
      if (!child)
        throw new Error(`Unknown command path: ${override.path.join(" ")}`);
      command = child;
    }
    const positional = command.argument?.name.replace(
      /-([a-z])/g,
      (_, c: string) => c.toUpperCase()
    );
    const inputs: Record<string, Input> = {};
    if (positional) {
      inputs[positional] = {
        type: "string",
        description: command.argument!.description,
      };
    }
    for (const option of command.options) {
      if (
        HIDDEN_OPTIONS.includes(option.name) ||
        Object.hasOwn(inputs, option.name) ||
        override.hiddenOptions?.includes(option.name)
      )
        continue;
      const positive =
        command.options.find(
          (candidate) => candidate.name === option.name && !candidate.negated
        ) ?? option;
      inputs[option.name] = {
        type: positive.takesValue
          ? positive.repeatable
            ? "array"
            : "string"
          : "boolean",
        description: positive.description,
        ...(positive.takesValue && positive.repeatable
          ? { items: STRING_ITEMS }
          : {}),
        flag: positive.negated ? undefined : positive.long,
        falseFlag: command.options.find(
          (candidate) => candidate.name === option.name && candidate.negated
        )?.long,
      };
    }
    Object.assign(inputs, override.inputs, SHARED_INPUTS);
    return {
      name,
      command: override.path,
      blockedFlags: command.options.flatMap(({ name, long }) =>
        long && CONNECTION_OPTIONS.includes(name) ? [long] : []
      ),
      json: override.json,
      positional,
      description: `${command.description}. ${override.hint}`,
      inputs,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(inputs).map(
            ([key, { flag: _flag, falseFlag: _falseFlag, ...schema }]) => [
              key,
              schema,
            ]
          )
        ),
        required: [
          ...(command.argument?.required ? [positional!] : []),
          ...(override.required ?? []),
        ],
        additionalProperties: false,
      },
      annotations: override.annotations,
    };
  });
}

/** Tool names enabled by each server profile. */
export const PROFILES: Record<Profile, string[]> = {
  core: [],
  media: [],
  all: [],
};
for (const [name, { profile }] of Object.entries(TOOL_OVERRIDES)) {
  PROFILES[profile].push(name);
  PROFILES.all.push(name);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateInput(
  key: string,
  value: unknown,
  input: Input
): string | undefined {
  if (input.enum && !input.enum.includes(value as string)) {
    return `argument '${key}' must be one of ${input.enum.join(", ")}`;
  }
  const expected = {
    string: "a string",
    boolean: "a boolean",
    integer: "an integer",
    array: "an array of strings",
  }[input.type];
  const valid =
    input.type === "array"
      ? Array.isArray(value) && value.every((item) => typeof item === "string")
      : input.type === "integer"
        ? Number.isInteger(value)
        : typeof value === input.type;
  if (!valid) return `argument '${key}' must be ${expected}`;
  if (
    input.type === "integer" &&
    ((value as number) < input.minimum! || (value as number) > input.maximum!)
  ) {
    return `argument '${key}' must be an integer from ${input.minimum} to ${input.maximum}`;
  }
}

function validateQuestions(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return "argument 'questions' must be a non-empty array of questions";
  }
  for (const [index, question] of value.entries()) {
    const prefix = `questions[${index}]`;
    if (!isObject(question)) return `argument '${prefix}' must be an object`;
    for (const key of Object.keys(question)) {
      if (!Object.hasOwn(QUESTION_INPUTS, key)) {
        return `unknown argument '${key}' in ${prefix}; valid: ${Object.keys(QUESTION_INPUTS).join(", ")}`;
      }
    }
    for (const key of QUESTION_REQUIRED) {
      if (question[key] === undefined)
        return `missing required argument '${prefix}.${key}'`;
    }
    for (const [key, input] of Object.entries(QUESTION_INPUTS)) {
      if (question[key] === undefined) continue;
      const error = validateInput(`${prefix}.${key}`, question[key], input);
      if (error) return error;
    }
    if ((question.id as string).includes("=")) {
      return `argument '${prefix}.id' must not contain "="`;
    }
    const criteria = QUESTION_CRITERIA[question.type as Question["type"]];
    if (criteria && question[criteria] === undefined) {
      return `missing required argument '${prefix}.${criteria}'`;
    }
    if (criteria && (question[criteria] as string[]).length === 0) {
      return `argument '${prefix}.${criteria}' must be a non-empty array of strings`;
    }
    for (const key of ["choices", "levels"]) {
      if (
        (question[key] as string[] | undefined)?.some((label) =>
          label.includes(",")
        )
      ) {
        return `argument '${prefix}.${key}' must not contain labels with ","`;
      }
    }
  }
}

/** Validate tool inputs and translate them to CLI arguments and optional stdin. */
export function toolArgv(
  tools: ReturnType<typeof buildTools>,
  name: string,
  args: unknown
): { argv: string[]; stdin?: string } | { error: string } {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) return { error: `Unknown tool: ${name}` };
  if (args === undefined) args = {};
  if (!isObject(args)) return { error: "arguments must be an object" };
  const inputs = tool.inputs;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(inputs, key)) {
      return {
        error: `unknown argument '${key}' for ${name}; valid: ${Object.keys(inputs).join(", ")}`,
      };
    }
  }
  const argv = [...tool.command];
  if (tool.positional && args[tool.positional] !== undefined)
    argv.push(args[tool.positional] as string);
  if (tool.json) argv.push("--json");
  for (const [key, input] of Object.entries(inputs)) {
    const value = args[key];
    const required = tool.inputSchema.required.includes(key);
    if (value === undefined || (required && value === "")) {
      if (required)
        return { error: `missing required argument '${key}' for ${name}` };
      continue;
    }
    const error =
      key === "questions"
        ? validateQuestions(value)
        : validateInput(key, value, input);
    if (error) return { error };
    if (key === tool.positional && (value as string).startsWith("-")) {
      return { error: `argument '${key}' must not start with "-"` };
    }
    if (key === "questions") {
      for (const question of value as Question[]) {
        argv.push(`--${question.type}=${question.id}=${question.question}`);
        const criteria = QUESTION_CRITERIA[question.type];
        if (criteria)
          argv.push(
            `--${criteria}=${question.id}=${question[criteria]!.join(",")}`
          );
      }
    } else if (input.type === "boolean") {
      const flag = value ? input.flag : input.falseFlag;
      if (flag) argv.push(flag);
    } else if (input.flag) {
      for (const item of Array.isArray(value) ? value : [value])
        argv.push(`${input.flag}=${item}`);
    }
  }
  const extraArgs = (args.extraArgs as string[] | undefined) ?? [];
  const blocked = tool.blockedFlags.find((flag) =>
    extraArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`))
  );
  if (blocked) {
    return {
      error: `extraArgs must not set ${blocked}; set it in the MCP server environment`,
    };
  }
  argv.push(...extraArgs);
  return name === "decide"
    ? { argv, stdin: (args.state as string | undefined) ?? "" }
    : { argv };
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Map drained child output and exit status to an MCP tool result. */
export function toolResult(run: Run): CallToolResult {
  const stdout = run.stdout.trim();
  let parsed: unknown;
  let validJson = true;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    validJson = false;
  }
  const failed =
    run.code !== 0 ||
    run.signal != null ||
    run.timedOut ||
    !validJson ||
    (isObject(parsed) && parsed.success === false);
  const text = failed
    ? [
        stdout,
        run.stderr.trim(),
        run.timedOut ? `timed out after ${run.timeoutMs}ms` : "",
      ]
        .filter(Boolean)
        .join("\n") || `exited with ${run.signal ?? `code ${run.code}`}`
    : stdout;
  return {
    content: [{ type: "text", text }],
    ...(isObject(parsed) ? { structuredContent: parsed } : {}),
    ...(failed ? { isError: true } : {}),
  };
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`
      );
    }
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function waitForExit(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = () => {
      if (timer) clearTimeout(timer);
      child.off("exit", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    child.once("exit", done);
  });
}

async function waitForGroupExit(
  child: ChildProcess,
  pid: number,
  ms: number
): Promise<void> {
  const deadline = Date.now() + ms;
  await waitForExit(child, ms);
  while (groupAlive(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(25, remaining))
    );
  }
}

const kills = new WeakMap<ChildProcess, Promise<void>>();

/** Start one kill sequence per child, however many callers ask. */
export function killChild(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve();
  const pending = kills.get(child);
  if (pending) return pending;
  const kill = terminateChild(child);
  kills.set(child, kill);
  return kill;
}

/** Ask the child's process group to exit, then force it after a grace period. */
async function terminateChild(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn(
        "taskkill",
        ["/pid", String(child.pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true }
      );
      killer.once("error", () => resolve());
      killer.once("close", () => resolve());
    });
    return;
  }
  const pid = child.pid;
  signalGroup(pid, "SIGTERM");
  await waitForGroupExit(child, pid, KILL_GRACE_MS);
  if (
    (child.exitCode === null && child.signalCode === null) ||
    groupAlive(pid)
  ) {
    signalGroup(pid, "SIGKILL");
  }
}

function runTool(
  command: { argv: string[]; stdin?: string },
  args: Record<string, unknown>,
  children: Set<ChildProcess>,
  signal?: AbortSignal
): Promise<CallToolResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
    delete env.FORCE_COLOR;
    delete env.AI_CLI_PREVIEW;
    const timeoutMs = (args.timeoutMs as number | undefined) ?? 600000;
    const child = spawn(
      process.execPath,
      [...process.execArgv, process.argv[1]!, ...command.argv],
      {
        cwd: args.cwd as string | undefined,
        env,
        stdio: [
          command.stdin === undefined ? "ignore" : "pipe",
          "pipe",
          "pipe",
        ],
        detached: true,
        windowsHide: true,
      }
    );
    children.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let spawnError: string | undefined;
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      spawnError = error.message;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      void killChild(child);
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      clearTimeout(timer);
      void killChild(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("close", (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      children.delete(child);
      if (aborted) {
        resolve(errorResult("tool call aborted"));
        return;
      }
      resolve(
        spawnError === undefined
          ? toolResult({
              code,
              signal: exitSignal,
              stdout,
              stderr,
              timedOut,
              timeoutMs,
            })
          : errorResult(spawnError)
      );
    });
    if (child.stdin) {
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") process.stderr.write(`${error.message}\n`);
      });
      child.stdin.end(command.stdin);
    }
  });
}

/** List a profile's tools and run them as child CLI processes. */
export function createToolMethods(
  tools: ReturnType<typeof buildTools>,
  profile: Profile,
  children: Set<ChildProcess>
) {
  const listed = tools
    .filter((tool) => PROFILES[profile].includes(tool.name))
    .map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    }));
  const callTool = async (
    name: string,
    args: unknown,
    ctx: ToolCallContext
  ): Promise<CallToolResult> => {
    if (!PROFILES[profile].includes(name)) {
      return errorResult(
        `${name} is not enabled in profile ${profile}; start the server with \`ai mcp --profile media\` or \`--profile all\``
      );
    }
    const command = toolArgv(tools, name, args);
    if ("error" in command) return errorResult(command.error);
    return runTool(
      command,
      isObject(args) ? args : {},
      children,
      ctx.signal
    ).catch((error: unknown) =>
      errorResult(error instanceof Error ? error.message : String(error))
    );
  };
  return { listed, callTool };
}

/** Parse `AI_CLI_MCP_DRAIN_TIMEOUT_MS`, warning and falling back when invalid. */
export function parseDrainTimeout(value: string | undefined): number {
  if (value === undefined) return DEFAULT_DRAIN_TIMEOUT_MS;
  const trimmed = value.trim();
  if (trimmed === "") return DEFAULT_DRAIN_TIMEOUT_MS;
  if (!/^\d+$/.test(trimmed)) return warnDrainTimeout(value);
  const parsed = Number(trimmed);
  if (parsed > 2_147_483_647) return warnDrainTimeout(value);
  return parsed;
}

function warnDrainTimeout(value: string): number {
  process.stderr.write(
    `Ignoring AI_CLI_MCP_DRAIN_TIMEOUT_MS=${JSON.stringify(value)}; expected an integer from 0 to 2147483647\n`
  );
  return DEFAULT_DRAIN_TIMEOUT_MS;
}

/** Serve newline-delimited MCP requests on stdin and stdout. */
export async function runMcp(program: Command, args: string[]): Promise<void> {
  const tools = buildTools(program.definition());
  let profile: Profile = "core";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: ai mcp [--profile core|media|all]\n\nStart an MCP server over stdio (default profile: core).\n\nOptions:\n  --profile <profile>  Enable core, media, or all tools\n  -h, --help           Display help\n"
      );
      return;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const value =
        arg === "--profile" ? args[++index] : arg.slice("--profile=".length);
      if (value !== "core" && value !== "media" && value !== "all") {
        process.stderr.write(`Unknown profile: ${value ?? "(missing)"}\n`);
        process.exitCode = 1;
        return;
      }
      profile = value;
    } else {
      process.stderr.write(`Unknown flag: ${arg}\n`);
      process.exitCode = 1;
      return;
    }
  }
  const children = new Set<ChildProcess>();
  const { listed, callTool } = createToolMethods(tools, profile, children);
  const server = createMcpServer({
    tools: listed,
    toolNames: tools.map((tool) => tool.name),
    callTool,
    capabilities: { tools: {} },
    instructions:
      "Generate text, images, video, and audio, and make typed decisions with the ai CLI.",
    drainTimeoutMs: parseDrainTimeout(process.env.AI_CLI_MCP_DRAIN_TIMEOUT_MS),
  });
  const terminate = () => {
    server.terminate();
    void Promise.all([...children].map(killChild)).finally(() =>
      process.exit(0)
    );
  };
  process.stdout.on("error", terminate);
  process.stdout.on("close", terminate);
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, terminate);
  try {
    await server.run();
  } finally {
    process.stdout.off("error", terminate);
    process.stdout.off("close", terminate);
    for (const signal of signals) process.off(signal, terminate);
  }
}
