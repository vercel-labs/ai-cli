import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll } from "vitest";

import { runNode } from "./process.js";

const tsx = fileURLToPath(import.meta.resolve("tsx"));

export const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=";
export const png = Buffer.from(pngBase64, "base64");

export function mediaFixture() {
  const directory = mkdtempSync(join(tmpdir(), "ai-cli-media-"));
  const preload = join(directory, "gateway.mjs");
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    preload,
    `
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const png = ${JSON.stringify(pngBase64)};
const mode = process.env.TEST_MODE;
if (mode === 'hang-ignore-term' && !process.argv.includes('mcp')) process.on('SIGTERM', () => {});
if (process.env.TEST_PID_FILE) appendFileSync(process.env.TEST_PID_FILE, process.pid + '\\n');
let statuses = 0;
let imageCalls = 0;
let textCalls = 0;
globalThis.fetch = async (url, init) => {
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  const headers = Object.fromEntries(new Headers(init?.headers));
  const route = new URL(String(url)).pathname;
  appendFileSync(process.env.TEST_REQUESTS, JSON.stringify({ url: String(url), route, body, headers }) + '\\n');
  if (mode === 'hang' || mode === 'hang-ignore-term') return new Promise(() => setInterval(() => {}, 1000));
  if (route.endsWith('/models')) {
    if (mode === 'catalog-failure') return new Response('', { status: 503 });
    if (mode === 'catalog-malformed') return Response.json({ data: {} });
    if (mode === 'catalog-missing') return Response.json({ data: [{ id: 'openai/gpt-image-2', type: 'image' }] });
    return Response.json({ data: [
      ...(mode === 'partial' ? [{ id: 'test/fail', type: 'image' }] : []),
      { id: 'openai/gpt-image-2', type: 'image' },
      { id: 'openai/gpt-5.5', type: 'language' },
      { id: 'google/gemini-3-pro-image', type: 'language', owned_by: 'google', tags: ['image-generation'] },
      ...(mode === 'arrow-catalog' ? [
        { id: 'quiverai/arrow-2', type: 'language' },
        { id: 'quiverai/arrow-2-telos', type: 'language' }
      ] : []),
      { id: 'bytedance/seedance-2.0', type: 'video', video_capabilities: { durations: [4, 15] }, supported_specifications: ['video-v4'], modalities: { input: ['text', 'image'], output: ['video'] } }
    ] });
  }
  if (route.endsWith('/endpoints')) return Response.json({ data: { endpoints: [] } });
  if (mode === 'failure' || (mode === 'partial' && headers['ai-model-id']?.includes('fail'))) return Response.json({ error: { message: 'Unsupported requested setting' } }, { status: 400 });
  if (route.endsWith('/image-model')) {
    imageCalls++;
    if (mode === 'partial-image-batch' && imageCalls === 2) return Response.json({ error: { message: 'one image batch failed' } }, { status: 503 });
    const count = mode === 'short-image-batch' ? 1 : body.n;
    return Response.json({
    images: Array.from({ length: count }, () => png), usage: { inputTokens: 12, outputTokens: 34, totalTokens: 46 },
    warnings: mode === 'warnings' ? [{ type: 'unsupported', feature: 'style' }] : [],
    providerMetadata: { openai: { images: Array.from({ length: count }, () => ({ revisedPrompt: 'revised' })) }, gateway: { cost: '0.123' } }
  }, { headers: { 'x-request-id': 'image-id' } });
  }
  if (route.endsWith('/language-model') && mode === 'partial-text-batch' && ++textCalls === 2) return Response.json({ error: { message: 'one text call failed' } }, { status: 503 });
  if (route.endsWith('/language-model')) {
    const respond = () => Response.json({
      content: mode === 'tool' ? [
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'image_generation', input: '{}', providerExecuted: true },
        { type: 'tool-result', toolCallId: 'call-1', toolName: 'image_generation', result: { result: png, outputFormat: 'webp', revisedPrompt: 'tool revised' } }
      ] : mode === 'arrow-catalog' ? [ { type: 'text', text: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>' } ]
        : [ { type: 'text', text: 'Two generated images' }, ...[1, 2].map(() => ({ type: 'file', data: { type: 'data', data: png }, mediaType: 'image/png' })) ],
      finishReason: { unified: 'stop', raw: 'STOP' }, usage: { inputTokens: { total: 12 }, outputTokens: { total: 34 } }, warnings: [],
      response: { id: 'language-id' }
    });
    if (mode !== 'slow-text') return respond();
    // Slow enough that a timeout shared across queued --n calls would abort them.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(respond()), 400);
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
    });
  }
  if (route.endsWith('/video-model/start')) return Response.json({ operation: { id: 'job', n: body.n }, warnings: [], providerMetadata: { gateway: { asyncJob: { jobId: 'job' } } } });
  if (route.endsWith('/video-model/status')) {
    if (mode === 'stalled-status') return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    if (mode === 'status-error') return Response.json({ status: 'error', error: 'provider failed' });
    if (mode === 'pending' || (mode === 'poll' && statuses++ === 0)) return Response.json({ status: 'pending', warnings: [] });
    if (mode === 'partial-video-batch' && body.operation.n === 1) return Response.json({ status: 'error', error: 'one video batch failed' });
    if (mode === 'mixed-download') return Response.json({ status: 'completed', videos: [
      { type: 'url', url: 'https://example.com/good.webm', mediaType: 'video/webm' },
      { type: 'url', url: 'https://example.com/bad.webm', mediaType: 'video/webm' }
    ], warnings: [] });
    if (mode === 'download-generic') return Response.json({ status: 'completed', videos: [
      { type: 'url', url: 'https://example.com/movie.webm', mediaType: 'application/octet-stream' }
    ], warnings: [] });
    const count = mode === 'short-video-batch' && body.operation.n === 2 ? 1 : (body.operation.n ?? 1);
    return Response.json({ status: 'completed', videos: Array.from({ length: count }, (_, i) => mode === 'download' ? { type: 'url', url: 'https://example.com/movie.webm', mediaType: 'video/webm' } : { type: 'base64', data: Buffer.from('video' + (i+1)).toString('base64'), mediaType: 'video/webm' }), warnings: [], providerMetadata: { gateway: { cost: '0.42' } } }, { headers: { 'x-request-id': 'batch-' + (body.operation.n ?? 1) } });
  }
  if (route.endsWith('/movie.webm')) return mode === 'download-generic'
    ? new Response(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]), { headers: { 'content-type': 'application/octet-stream; charset=binary' } })
    : new Response('downloaded-video', { headers: { 'content-type': 'video/webm', 'content-length': '16' } });
  if (route.endsWith('/good.webm')) return new Response('good-video', { headers: { 'content-type': 'video/webm', 'content-length': '10' } });
  if (route.endsWith('/bad.webm')) return new Response('download failed', { status: 503 });
  throw new Error('Unexpected network request: ' + route);
};
// The SDK's Node.js download transport imports undici instead of global fetch.
createRequire(${JSON.stringify(import.meta.url)})('undici').fetch = globalThis.fetch;
`
  );
  const json = (value: unknown) => {
    const path = join(directory, `${crypto.randomUUID()}.json`);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const image = join(directory, "image.png");
  writeFileSync(image, png);
  async function run(
    args: string[],
    options: { mode?: string; input?: Uint8Array; built?: boolean } = {}
  ) {
    const requestPath = join(directory, `${crypto.randomUUID()}.jsonl`);
    writeFileSync(requestPath, "");
    const executable = options.built
      ? ["--import", preload, join(import.meta.dirname, "../../dist/index.js")]
      : [
          "--import",
          tsx,
          "--import",
          preload,
          join(import.meta.dirname, "../index.ts"),
        ];
    const { stdout, stderr, exitCode } = await runNode(
      [...executable, ...args],
      {
        cwd: directory,
        env: {
          ...process.env,
          AI_GATEWAY_API_KEY: "test-key",
          AI_CLI_OUTPUT_DIR: "",
          TEST_REQUESTS: requestPath,
          TEST_MODE: options.mode ?? "",
        },
      },
      options.input
    );
    const requests = readFileSync(requestPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { stdout, stderr, exitCode, requests };
  }
  const spawned = new Set<ChildProcess>();
  afterAll(() => {
    for (const child of spawned) child.kill("SIGKILL");
  });
  function spawn(
    args: string[],
    options: { mode?: string; env?: NodeJS.ProcessEnv } = {}
  ) {
    const requestPath = join(directory, `${crypto.randomUUID()}.jsonl`);
    writeFileSync(requestPath, "");
    const pidFile = join(directory, `${crypto.randomUUID()}.pids`);
    writeFileSync(pidFile, "");
    const child = spawnProcess(
      process.execPath,
      [
        "--import",
        preload,
        join(import.meta.dirname, "../../dist/index.js"),
        ...args,
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          AI_GATEWAY_API_KEY: "test-key",
          AI_CLI_OUTPUT_DIR: "",
          TEST_REQUESTS: requestPath,
          TEST_PID_FILE: pidFile,
          TEST_MODE: options.mode ?? "",
          ...options.env,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }
    );
    spawned.add(child);
    child.once("close", () => spawned.delete(child));
    return { child, pidFile };
  }
  return { directory, image, json, run, spawn };
}
