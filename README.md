# dsh-think-summary-en

[![CI](https://github.com/Sicaduj/dsh-think-summary-EN/actions/workflows/ci.yml/badge.svg)](https://github.com/Sicaduj/dsh-think-summary-EN/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-0.4.1--alpha.1-4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[简体中文](README.zh-CN.md)

An English-language [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin
that turns each reasoning step into **one or two plain English progress sentences**, so a long
agent run stays skimmable. The full chain of thought is still one click away.

This is an English conversion of the MIT-licensed
[Drifter-yh/dsh-think-summary](https://github.com/Drifter-yh/dsh-think-summary) plugin (upstream
v0.3.0). It is a community project and is not affiliated with or maintained by DeepSeek AI.

## Recent updates

- **Editable Think Summary Settings.** Edit the live configuration from **Settings → Think
  Summary** or **Plugins → dsh-think-summary-en → Configure**. The form validates as you type
  and again in the host schema, writes only changed fields with **Save changes**, and offers
  **Discard**. It shows loading, read-only, and unavailable states, and keeps your draft when a
  concurrent save causes a conflict.
- **Editable summary length and rate limiting.** `maxProgressChars` (default 240, range
  40–4000) controls both the prompt and the returned text; saved changes apply to the next
  summary without a restart, and a non-default cap gets its own cache key so previously
  trimmed summaries are regenerated at the new length. `rateLimit`, `rateWindowMs`, and
  `rateRetryMs` are editable and followed live by the browser's sliding-window limiter.
- **Editable concurrency.** `maxConcurrentRequests` (default 3, range 1–64) caps simultaneous
  browser summary requests, and `maxConcurrentCalls` (default 2, range 1–64) caps simultaneous
  host model calls. Extra work waits in a first-in, first-out queue; saved changes apply live,
  and the status endpoint reports both limits.
- **Editable summary appearance.** Font family, size, weight, style, line height, and text
  color apply only to the summary text and the collapsed fallback preview. The live preview
  uses unsaved draft values, and **Discard** returns it to saved values. Saved styles are
  applied inline to rendered rows and fallback previews and update mounted rows immediately;
  the Thinking heading, status labels, and expanded raw reasoning keep Harness styling.
- **English conversion and DeepSeek Flash defaults.** The prompt, parser, UI, and documentation
  are English, and the default route is the official DeepSeek API (`deepseek-official` /
  `deepseek-flash`). Progress summaries are cached on the host and in the browser, deduplicated
  while in flight, and bounded by host call budgets and the client rate limit. See
  [How it works](#how-it-works), [Cost and latency](#cost-and-latency), and
  [Privacy and security](#privacy-and-security).

Release status: 0.6.0 is current in [CHANGELOG.md](CHANGELOG.md). It updates the plugin for
DeepSeek Harness `0.4.1-alpha.1` and includes the editable Settings page, summary length,
rate limiting, concurrency, and appearance controls.

## The problem

Harness renders the model's **raw** chain of thought. In a long task that means:

- collapsed: a one-line excerpt that tells you little, plus a step list like
  "ran a command, read a file, searched code";
- expanded: several thousand words of stream-of-consciousness, in the order the model
  happened to think it.

Codex feels different because it shows a **summary that the model itself produces**
(OpenAI's reasoning-summary channel). DeepSeek has no such channel, so this plugin generates
the summary locally with one extra cheap call per settled step.

## What it does

Before:

```text
› Thinking   I need to find why the collapsed row still shows the old labels. I will
             inspect the client strings, then check the host prompt and tests.
```

After:

```text
› Thinking · Progress
  I found the stale labels in the client and will update them before rerunning the tests.
```

Click the row to read the original reasoning, rendered as Markdown exactly as before.

To get the Codex-like flow, where each settled step shows a progress line without expanding,
set `collapseTiming: next-input` for `ui-chat` in your profile's `cordis.patch.yml`. The latest
turn then stays open until your next message.

## Install

From GitHub:

```bash
dsh plugin --profile <your-profile> add github:Sicaduj/dsh-think-summary-EN
```

Or clone the repository and install the local directory:

```bash
git clone https://github.com/Sicaduj/dsh-think-summary-EN.git
dsh plugin --profile <your-profile> add ./dsh-think-summary-EN
```

Some builds also expose a plugin registry under **Settings → Plugins**. Restart Harness once
after installing: the host half is loaded as a forked module and cannot be hot-swapped.

## Settings

Open **Settings** (the account menu → **Settings**, or `Ctrl+Alt+,` on Windows/Linux) and choose
**Think Summary** in the sidebar. The same form is available from **Plugins →
dsh-think-summary-en → Configure**.

The page edits the live plugin configuration through DSH's shared configuration form service:

- provider and model
- enable/disable summaries
- maximum input characters, maximum output tokens, maximum summary characters, and minimum input characters
- per-window summary request count, rate window length, and paused retry interval
- simultaneous browser request and model call limits
- per-call timeout
- per-session and per-process call ceilings
- summary typography: font family, font size, font weight, font style, line height, and text color

Only fields you have changed since editing began are sent when you choose **Save changes**.
Invalid values show an inline error and disable Save. Accepted changes are validated again by
the host schema, apply immediately without restarting the plugin, and are persisted in the
profile's `cordis.patch.yml`. The page shows a loading message until the config form is ready.
When the profile configuration is read-only, it says so and disables the fields and Save; when
the config form is unavailable or the entry is not ready, it shows an unavailable message
instead.

**Discard** returns the form and the appearance preview to the last accepted values. If another
editor saves the same profile first, Save reports a conflict and keeps your draft; choose
**Discard** to load the latest values before editing again.

## Defaults and configuration

The bundle row lives in `cordis.patch.yml` and uses the official DeepSeek API route by default:

- **Provider:** `deepseek-official` (displayed as **DeepSeek API**)
- **Model:** `deepseek-flash` (displayed as **DeepSeek-V4.1-Flash**)
- **Maximum input:** `maxInputChars: 12000`
- **Maximum summary:** `maxProgressChars: 240`

Use the Settings page above, or override values directly in your profile's `cordis.patch.yml`:

```yaml
- id: think-summary-en
  name: 'dsh-think-summary-en'
  config:
    provider: deepseek-official       # any registered LLM route
    model: deepseek-flash             # DeepSeek-V4.1-Flash
    enabled: true                     # master switch; false = no model calls
    maxOutputTokens: 2000             # budget for reasoning + answer tokens
    maxInputChars: 12000              # longer traces are clamped head+tail
    maxProgressChars: 240             # summary output is trimmed at a word boundary
    maxCallsPerSession: 300           # per-session cost ceiling
    maxCallsTotal: 600                # per-process cost ceiling
    rateLimit: 60                     # browser requests allowed per rate window
    rateWindowMs: 600000              # sliding window length (10 minutes)
    rateRetryMs: 60000                # paused-row retry interval (1 minute)
    maxConcurrentRequests: 3          # simultaneous browser summary requests
    maxConcurrentCalls: 2             # simultaneous model calls
    summaryFontFamily: ''             # empty inherits the UI font; or e.g. 'Georgia, serif'
    summaryFontSize: 13               # summary text size in pixels (9-48)
    summaryFontWeight: '400'          # 300, 400, 500, 600, 700, or 800
    summaryFontStyle: normal          # normal or italic
    summaryLineHeight: 21             # summary line height in pixels (12-72)
    summaryColor: ''                  # hex text color, e.g. '#d6d6d6'; empty inherits the theme color
```

| Key | Default | Settings UI | Meaning |
| --- | --- | --- | --- |
| `enabled` | `true` | Yes | Master switch. `false` keeps the UI but makes no model calls. |
| `provider` / `model` | `deepseek-official` / `deepseek-flash` | Yes | Route used for summarizing (DeepSeek-V4.1-Flash). |
| `maxInputChars` | `12000` | Yes (100–200000) | Reasoning is clamped head+tail beyond this many characters. |
| `maxOutputTokens` | `2000` | Yes (50–32768) | Total completion budget. |
| `timeoutMs` | `25000` | Yes (1000–300000) | Per-call timeout. |
| `minChars` | `160` | Yes (160–100000) | Steps shorter than this are not summarized; 160 is the enforced floor. |
| `maxProgressChars` | `240` | Yes (40–4000) | Progress summaries longer than this are trimmed at a word boundary with an ellipsis. |
| `rateLimit` | `60` | Yes (1–10000) | Browser summary requests allowed per sliding rate window. |
| `rateWindowMs` | `600000` | Yes (1000–3600000) | Length of the client-side sliding rate window in milliseconds. |
| `rateRetryMs` | `60000` | Yes (1000–600000) | Wait before a rate-limited row retries, in milliseconds. |
| `maxConcurrentRequests` | `3` | Yes (1–64) | Maximum summary requests the browser may have in flight; extra requests wait in order. |
| `maxConcurrentCalls` | `2` | Yes (1–64) | Maximum summary calls the host may send to the configured model at once; extra calls wait in order. |
| `maxCallsPerSession` / `maxCallsTotal` | `300` / `600` | Yes (0–10000 / 0–100000) | Hard cost ceilings; 0 disables calls. |
| `summaryFontFamily` | `''` (inherit) | Yes (max 200 chars) | CSS `font-family` for the Thinking summary text. Empty inherits the UI font. |
| `summaryFontSize` | `13` | Yes (9–48) | Summary text size in pixels. |
| `summaryFontWeight` | `'400'` | Yes (300, 400, 500, 600, 700, 800) | Summary text weight. |
| `summaryFontStyle` | `normal` | Yes (`normal`, `italic`) | Summary text style. |
| `summaryLineHeight` | `21` | Yes (12–72) | Summary line height in pixels. |
| `summaryColor` | `''` (inherit) | Yes (6-digit hex or empty) | Summary text color, e.g. `#d6d6d6`; empty inherits the theme text color. |
| `cacheFile` | `~/.dsh/storages/think-summary-en/cache.json` | No (profile file only) | Persisted cache; read at startup. |

Typography settings affect only the summary text block under the Thinking heading, plus the
collapsed fallback preview when no summary is available. The Thinking heading, status labels,
and the expanded raw reasoning keep Harness's own styling. Leave **Summary font family** empty to
inherit the UI font, or enter a CSS family list such as `Georgia, 'Times New Roman', serif`.
The **Summary appearance** card includes a live preview block that uses the current unsaved
draft values, so font family, size, weight, style, line height, and color can be checked before
saving; **Discard** returns the preview to the saved values. Saved values are applied as inline
styles to rendered summary rows and to the collapsed fallback preview, and mounted rows update
immediately when the saved settings change. The color control combines a native picker, a hex
text field, and **Use theme color** to return to inheriting the active theme's text color.

The host automatically selects the configured model's lowest reasoning effort. On
`deepseek-official/deepseek-flash` that is `off`, which keeps the summary call cheap and fast.

Emergency switch: run `localStorage.setItem('dsh-think-summary.enabled', 'false')` in the
browser to disable requests for that page without touching the profile.

## How it works

```text
browser                                              host process
┌───────────────────────────┐   POST /summarize   ┌──────────────────────────────┐
│ shadows assistant-step    │ ──────────────────▶ │ ctx.llm.stream()             │
│ collapsed → progress line │ ◀────────────────── │   provider/model from config │
│ expanded  → raw reasoning │     1–2 sentences   │ content-hash cache + budget  │
└───────────────────────────┘                     └──────────────────────────────┘
```

- The client registers `conversation.chat.node` at `priority: -1` for `assistant-step`,
  filtering blocks exactly like the shipped renderer (`groupPart` rules, `text` /
  `reasoning` / `image`; tool calls stay separate nodes).
- A summary is requested only when a step **settles**, never mid-stream.
- The host prompt asks for one or two natural English progress sentences about an English
  reasoning trace within the configured `maxProgressChars` (default 240), with no bullets, no
  code, and no Markdown. The parser also strips accidental lists, headings, code fences, and
  labels such as `Progress:`, keeps the first two sentences, preserves decimals and common
  abbreviations, and caps the result at `maxProgressChars` on a word boundary.
- Summaries are keyed by a SHA-1 of the prompt version, the non-default progress character cap,
  and the clamped reasoning text, so a repeated trace is served from the cache instead of a new
  model call while its entry remains. The current `maxProgressChars` is read for every request;
  a non-default value changes the key, so a summary trimmed at the default length is not reused
  after you raise the cap. Stale Chinese summaries are not reused, and the disk cache survives
  restarts.
- The client caches summaries in memory and shares one in-flight request for identical text;
  unmounting rows cancels the request only when no other row still needs it. A failed step is
  not retried for ten minutes, and five consecutive request failures pause new requests for
  one minute.
- Runtime preferences are declared as volatile fields in the exported `Config` schema. The
  Settings page edits them through DSH's `configForms` service; the host reads the current
  values on every request and the browser follows the live settings snapshot, so saved changes
  apply without restarting the plugin.
- Any failure (no route, timeout, truncation, empty output) degrades to the original one-line
  excerpt. The plugin never makes the transcript worse than stock.

## Cost and latency

One cheap call per settled step. On the official DeepSeek API route, DeepSeek-V4.1-Flash is a
paid model; a 40-step run can make up to 40 summary calls. The default budgets and input/output
caps exist on purpose. Lower `maxCallsPerSession`, `maxCallsTotal`, or `maxInputChars`, or set
`enabled: false`, to reduce spend.

Rows older than three hours are not backfilled, so opening an old session does not trigger a
wave of calls.

The client also rate-limits itself with a configurable **sliding window**, by default 60
requests per 10 minutes (`rateLimit` and `rateWindowMs` above). When the window is full the
row shows `Summary paused` and retries after `rateRetryMs` (default 60 seconds), recovering
automatically once the window slides. Saved changes to the rate-limit settings are followed
live by the browser. Host-side `skipped` answers (budget exhausted or
disabled) suppress retries for ten minutes, so scrolling a row in and out does not re-hit the
endpoint.

Separately, the **Concurrency** settings cap how many summary requests can be in flight at once.
The browser defaults to 3 (`maxConcurrentRequests`) and the host defaults to 2 model calls
(`maxConcurrentCalls`). Additional requests or model calls wait in a first-in, first-out queue,
and identical text is deduplicated by content hash before it uses a slot. Both limits can be
changed live in Settings, and the host's `GET /dsh-think-summary/status` response reports the
current values along with the progress cap and rate-limit settings.

## Privacy and security

- Reasoning text is sent **only** to the provider you configure — by default the official
  DeepSeek API route (`deepseek-official` / `deepseek-flash`).
- Summaries are cached locally at `~/.dsh/storages/think-summary-en/cache.json`.
- The HTTP endpoint (`/dsh-think-summary/*`) accepts loopback connections only, consults
  Harness's request rejection boundary when one is available, caps request bodies at 512 KB,
  requires `POST` for summarizing, and runs at most `maxConcurrentCalls` model calls at a time
  (default two).
- No telemetry, no analytics, and no network calls other than the model request.

## Compatibility

- Targets Harness `^0.4.1-alpha.1` on the `web` and `desktop` profiles. The bundle installs and
  boots on DeepSeek Harness `0.4.1-alpha.1`, and its client bundle is served by the web shell.
- Uses the DSH 0.4.1 **Think Summary** Settings section and Plugins page **Configure** form
  with the shared `configForms` service: editing, validation, save, persistence to the profile
  patch, and live host status updates all work without a restart.
- Follows the DSH 0.4.1 Chat Node contract: the shadowed `assistant-step` registration carries
  the `chat` locale seat and follows `usePresentation` folded-reply policy; reasoning rows
  register with the Turn-process disclosure through `useGroupAction`; images use
  `loadImage` when `renderSlot` is unavailable; and interrupted steps show the localized
  stopped marker (falling back to `Stopped`).
- The host summary route registers through Cordis `ctx.effect` with WebServer
  `auth: 'required'`, so plugin reload disposes the route cleanly before re-registering it.
- The plugin shadows the shipped `assistant-step` renderer. A Harness release that changes the
  node contract can break rendering; the renderer is wrapped in an error boundary that falls
  back to plain text.

## Limitations

- **English only.** The summary prompt asks for English progress from English reasoning
  traces; UI labels and documentation are English.
- **File mentions** (`@path`) inside assistant text render as plain text for now.
- **History is not fully backfilled** (3-hour window) to keep costs predictable.
- **Cache path is boot-time configuration.** Change `cacheFile` in `cordis.patch.yml` rather
  than in the Settings page; runtime fields update live without a restart.
- Tool calls are still rendered by Harness itself; only `assistant-step` nodes are shadowed.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No progress lines anywhere | Is the plugin enabled? Check `curl http://127.0.0.1:<port>/dsh-think-summary/status` |
| Row shows `Summary paused` | Hover for the reason: rate window (wait for it to slide) or budget (raise the host ceilings) |
| Summary ends with `…` too early | Raise **Maximum summary characters** (`maxProgressChars`, default 240) in Settings |
| `skipped: budget` | Raise `maxCallsPerSession` / `maxCallsTotal` |
| `Summary output exceeded the maximum token limit` in the host log | Raise `maxOutputTokens` or lower `maxInputChars` |
| Summaries stop after a Harness update | Open an issue with the Harness version and the console error |

## Development

```bash
node --version                 # Node 22 or 24 recommended
npm ci
node --check index.js
node --check client.js
npm test
npm pack --dry-run
```

The host half is a Cordis plugin (`apply(ctx, config)`); the client half is an ESM module
registered through `window.__ModuleLoader__.load`. The host exports a Schemastery `Config`
schema whose volatile fields back the Settings form. CI runs dependency install, syntax checks,
unit tests, and a pack check on Node 22 and 24.

## License and attribution

MIT — see [LICENSE](LICENSE). Upstream source:
[Drifter-yh/dsh-think-summary](https://github.com/Drifter-yh/dsh-think-summary). Third-party
notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
