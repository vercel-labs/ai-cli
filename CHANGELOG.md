# Changelog

## Unreleased

### Improvements

- `ai mcp` serves MCP `2026-07-28` requests that carry the protocol version in `_meta`, including `server/discover`, result types, and cache hints, and still serves `2025-11-25` and older clients through `initialize`.
- `ai mcp` reports progress for tool calls that send a `progressToken`, honors `notifications/cancelled`, rejects duplicate in-flight request ids, and limits concurrent tool calls to eight.
- `ai mcp` answers `shutdown` immediately and then waits for in-flight calls before exiting. `AI_CLI_MCP_DRAIN_TIMEOUT_MS` sets that wait (default `30000`).

### Bug Fixes

- `ai mcp` sends `SIGTERM` to tool processes and escalates to `SIGKILL` after two seconds, so a cancelled or timed-out call can clean up.

## 0.9.2

<!-- release:start -->

### Improvements

- Update `sharp` and `undici` past recent security advisories. CI now audits the CLI's dependencies.

### Bug Fixes

- Always treat `AI_CLI_OUTPUT_DIR` as a directory, including when it does not exist yet. A path that names a file fails before any request is sent instead of writing a suffixed file beside it, and a directory that does not exist yet is created for the output.
- Keep `auth.json` private when it is rewritten. The key is written to a new file that only the owner can read and renamed into place, and an existing config directory with looser permissions is tightened to `0700`.
- `ai models` exits `1` with `Error: could not fetch models from AI Gateway` when the catalog cannot be fetched, so a script can tell a failed request from an empty list.

### Contributors

- @ctate

<!-- release:end -->

## 0.9.1

### Improvements

- Type-check the repository with `tsc-ts`. The published CLI is unchanged.

### Contributors

- @ctate

## 0.9.0

### New Features

- Add `ai login` and `ai logout`. `ai login` opens the AI Gateway API keys page, checks the key you paste, and saves it to `~/.config/ai-cli/auth.json`, so you no longer need to export `AI_GATEWAY_API_KEY` in every shell. `AI_GATEWAY_API_KEY` still takes priority. Authentication errors now say whether to run `ai login` or check your key.

### Contributors

- @Railly

## 0.8.1

### Bug Fixes

- Support `--n` for image models that use `generateText`, such as Gemini. ai-cli makes one call per requested image, with `--concurrency` limiting how many calls run at once.
- Give each image request its own `--timeout` window, so calls queued by `--concurrency` do not time out before they start.

### Contributors

- @lahfir

## 0.8.0

### New Features

- Add `ai mcp`, a stdio MCP server that exposes `ai` commands as typed tools (`text`, `image`, `decide`, `models`; `--profile media` or `all` adds video and audio). Tool inputs come from each command's own flags, and every call runs the same `ai` binary. The server reads `AI_GATEWAY_API_KEY` from its environment and rejects Gateway connection flags from agents.
- `--scope <team>` selects the Gateway team (ID or slug) on commands with Gateway connection options. `--team-id-or-slug` is still accepted and deprecated; `--scope` wins if both are passed.

### Bug Fixes

- `ai decide` now accepts `--base-url`, `--team-id-or-slug`, and `--headers`, and honors `AI_GATEWAY_BASE_URL` and `AI_GATEWAY_TEAM_ID_OR_SLUG`, so decision requests and short model name lookup use the selected Gateway team.
- `ai decide` requests now send the same `http-referer` and `x-title` headers as other commands.
- An empty `AI_GATEWAY_TEAM_ID_OR_SLUG` is treated as unset instead of sending an empty team header.

### Contributors

- @lahfir

## 0.7.0

### New Features

- Add `-i, --images` to `ai decide` so decision models such as Jev can judge images, alone or alongside stdin text or JSON. Upgrade to `ai` 7.0.139 and `@ai-sdk/gateway` 4.0.112, which add file parts to decision state. Requests now go to the gateway's `/decision-model` endpoint instead of `/evaluation-model`.

### Improvements

- Move repository development, builds, tests, and CI to Node.js and npm. Update installation requirements to Node.js 22+ and document the Node.js 24+ development workflow.

### Contributors

- @Railly

## 0.6.1

### Improvements

- Rename `ai evaluate` to `ai decide`, keeping `evaluate` as a backward-compatible alias. Help, documentation, and the bundled skill now use `decide`; existing evaluation documentation URLs redirect to `/docs/decide`.

### Contributors

- @ctate

## 0.6.0

### Breaking Changes

- Align image/video flags with AI SDK names: `--n`, image `--images` / `--mask`, video `--frame-images` / `--input-references`. Remove `--count`, image `--image`, `--quality`, `--style`, and the unreleased `--start-frame` / `--end-frame` aliases. Provider-specific settings now use `--provider-options` JSON.
- Image/video JSON now contains all artifacts and SDK diagnostics in per-model results with `elapsedMs`. Multiple media outputs always save to separate files. Image API discovery failures require an explicit API selection. Video defaults to SDK polling with a 600-second timeout.

### New Features

- Upgrade AI SDK to 7.0.123 and Gateway to 4.0.101. Expose native batching, seeds, retries, headers, Gateway routing/connection settings, masks, frame roles (including last-frame-only), references, FPS, audio and polling/download controls.
- Add `video start` / `video status` with persisted operations, webhook URLs and optional downloads. Expose language-image settings and provider tools, preserving all generated images and accompanying text.

### Improvements

- Restore “Generate anything from your terminal” as the headline in the landing page, social preview, CLI help, and package description.

### Bug Fixes

- Preserve native model capabilities, image call diagnostics, usage, warnings, provider metadata and all output media types. Report structured failures even in quiet mode; validate numeric inputs before requests and preserve zero seeds despite the current Gateway serialization bug.
- Reject malformed model catalogs during automatic image API selection and associate batched video outputs with their own call's response ID.
- Require an explicit image API when the catalog omits the selected model. Save successful image/video batches and status downloads after a sibling failure, and report short output counts as incomplete while keeping returned media.
- Keep successful video URL downloads when another URL in the same call fails, make URL downloads work in the published Node CLI, and sum reported Gateway cost fields across completed video batches.
- Resolve short language model names for explicit image `generateText` calls and infer saved video formats from generic status downloads. Clarify exit codes when a partial media result was saved.
- Keep automatic `generateText` routing for Quiver Arrow 2 SVG models when the Gateway image catalog omits them.

### Contributors

- @ctate

## 0.5.2

### Bug Fixes

- **Quiver Arrow SVG output** - `ai image` now extracts SVG markup returned by Arrow 2 and Arrow 2 Telos, saves SVG output from all Arrow image models with the `.svg` extension, and displays larger SVG previews on a white background

### Contributors

- @ctate

## 0.5.1

### New Features

- **AI SDK evaluation** - `ai evaluate` exposes AI SDK’s evaluation API with typed shell flags or a full JSON question map. Boolean, Choice, and Score questions share intact text or JSON state. Output preserves the SDK result, including probabilities, usage, provider metadata, and response information. Jev is the default evaluation model.
- **Evaluation model discovery** - `ai models --type evaluation` lists evaluation models; `AI_CLI_EVALUATION_MODEL` configures the evaluate default

### Contributors

- @ctate

## 0.5.0

### New Features

- **Semantic record commands** - `ai filter`, `ai rank`, and `ai pick` evaluate lines, JSON arrays, and JSONL with Jev through AI Gateway, preserving selected records and exposing probabilities, scores, usage, and timing with `--json`
- **Evaluation model discovery** - `ai models --type evaluation` lists evaluation models; `AI_CLI_EVALUATION_MODEL` configures the decision-command default

### Bug Fixes

- **Slow stdin pipelines** - commands wait for upstream output through EOF instead of discarding input if the first byte arrives after one second
- **Fail-fast record evaluation** - decision commands stop pending batches and cancel in-flight evaluation requests after the first batch failure

### Contributors

- @ctate

## 0.4.4

### New Features

- **Video resolution** - `ai video --resolution <WxH>` requests an explicit output resolution such as `1920x1080` from supported video models

### Bug Fixes

- **Non-PNG image previews** - image models that return JPEG or WebP data now display correctly in Kitty-compatible terminals while preserving the original format in saved files

### Contributors

- @Railly
- @ctate

## 0.4.3

### New Features

- **Configurable request timeouts** - `--timeout <seconds>` lets text, image, video and audio requests run longer than their per-command defaults, with validation for invalid or overflowing values (#79)

### Improvements

- **Leaner CLI runtime** - replaced the Commander dependency with a focused local argument parser while preserving existing CLI behavior (#77)

### Bug Fixes

- **Invalid model ID errors** - model IDs containing Unicode characters or spaces now fail immediately with an actionable validation error instead of being retried and reported as an invalid AI Gateway response (#80)

### Contributors

- @Railly
- @ctate

## 0.4.2

### New Features

- **Model info** - `ai models <model>` shows a detail card for any gateway model: context window, max output, pricing (input, output, cache read/write, web search), release date and per-provider latency, throughput and uptime; supports `--json` (#75)

### Contributors

- @ctate

## 0.4.1

### Bug Fixes

- **Aspect ratio for language-image models** - `--aspect-ratio` is now forwarded to Google language-image models like `google/gemini-2.5-flash-image`, which previously always generated 1:1 output; `--size` now warns when passed to these models instead of being silently ignored (#72)

### Contributors

- @ctate

## 0.4.0

### New Features

- **Audio commands** - `ai audio speak` generates speech from text and `ai audio transcribe` transcribes local files, URLs and piped audio (#66)
- **Audio playback previews** - generated speech plays automatically in interactive terminals with accurate waveform previews and opt-out flags (#68)

### Improvements

- **Longer image timeout** - image generation requests now use a 300-second timeout to better accommodate slower models (#64)

### Bug Fixes

- **Metadata-only JSON output** - `--json` keeps stdout parseable by forcing generated artifacts to files and disabling previews (#67)

### Contributors

- @atinux
- @piotrjoniec
- @ctate

## 0.3.1

### New Features

- **Video image inputs** — `ai video` now accepts `--image` / `-i` image inputs from local paths, `file://` URLs, `http(s)://` URLs and data URLs (#57)

### Improvements

- **Default output filenames** — generated text, image and video files now use response IDs when available and random 8-character IDs otherwise, replacing generic `output.*` filenames (#59)
- **Agent setup cleanup** — removed outdated opensrc references from local agent configuration (#58)

### Contributors

- @ctate

## 0.3.0

### New Features

- **Reference image inputs** — `ai image` and `ai text` now accept repeatable `--image` references from local paths, `file://` URLs, `http(s)://` URLs and data URLs
- **Vision stdin detection** — `ai text` can distinguish piped image bytes from piped text, enabling image prompts from stdin without treating binary data as prompt text

### Contributors

- @ctate

## 0.2.1

### Bug Fixes

- **Published CLI binary** — packages `ai` as a Node-targeted `dist/index.js` bundle and points npm's `bin`/`files` metadata at `dist`, fixing global installs that could not execute the TypeScript source (#52)

### Improvements

- **Node engine requirement** — declares and documents the Node.js 20+ runtime requirement for the CLI package (#52)

### Contributors

- @ctate

## 0.2.0

### New Features

- **Dynamic model discovery** — replaced hardcoded fallback model lists with live fetches from the AI Gateway API, so new models are available immediately without a CLI update (#48)
- **Model capabilities & metadata** — `ai models` now shows creator, capabilities, and pricing info for each model (#48)
- **Language-image model routing** — language models tagged with `image-generation` (e.g. Gemini) are automatically detected and routed through `generateText` instead of `generateImage` (#48)
- **Stdin image support for language-image models** — piping an image via stdin to a language-based image model now correctly passes the image data via the messages API (#48)

### Improvements

- **`--provider` renamed to `--creator`** — aligns with the AI Gateway's creator/model-name convention and reserves `--provider` for future multi-provider support (#48)
- **Deduplicated `--json` output** — `ai models --json` now returns a flat array where each model appears once with all its capabilities (#48)
- **Gateway fetch resilience** — failed gateway fetches are no longer permanently cached, so retries work correctly; requests time out after 5 seconds (#48)
- **Documentation overhaul** — filled gaps across README, web docs, and added a SKILL.md for agent integration (#42)
- **Favicon & OG images** — added favicon and Open Graph image generation to the web app (#40)
- **OG card refresh** — updated OG card to match the portless design and removed outdated tagline (#41)

### Bug Fixes

- **Mobile responsive overflow** — fixed layout overflow on the landing page for mobile viewports (#47)

### Breaking Changes

- **`ai completions` removed** — the shell completions command has been removed (#48)
- **`--provider` flag renamed to `--creator`** — update any scripts using `--provider` to use `--creator` instead (#48)

### Contributors

- @ctate
- @dancer

## 0.1.1

### Improvements

- **npm README** — replaced symlink with a real file so the README renders correctly on the npm registry (#38)

### Contributors

- @ctate

## 0.1.0

- Initial release of the new `ai-cli` — a lightweight, agent-native CLI for generating text, images, and video
- Commands: `ai text`, `ai image`, `ai video`, `ai models`, `ai completions`
- Multi-model comparison via comma-separated `-m` flag
- Inline terminal preview for images and video (Kitty graphics protocol)
- H.264 keyframe decoding via OpenH264 WASM — no native dependencies required
- Stdin piping support for chaining commands
- Shell completions for bash, zsh, and fish
